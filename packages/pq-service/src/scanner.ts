import { extractP2pkhAddressFromScriptPubKey } from './address.js';
import { PqDatabase, RegistryTxRow } from './db.js';
import { parseDpq1OpReturn } from './opReturn.js';
import { DogeRpcProvider, RpcBlock, RpcTransaction, RpcTxVout } from './providers.js';

export interface Dpq1ScannerOptions {
  startHeight: number;
  maxReorgDepth?: number;
  pollIntervalMs?: number;
  nowSec?: () => number;
}

export interface ScanSyncResult {
  fromHeight: number;
  toHeight: number;
  blocksScanned: number;
  registrationsFound: number;
  reorgRolledBackTo: number | null;
}

function isZeroValueOutput(vout: RpcTxVout): boolean {
  if (vout.valueKoinu !== undefined) {
    return BigInt(vout.valueKoinu) === 0n;
  }
  return vout.value === 0;
}

/**
 * Extracts a single valid DPQ1 OP_RETURN payload from a transaction.
 * Per §2.2: the transaction MUST contain EXACTLY ONE value=0 canonical 42-byte DPQ1 OP_RETURN output.
 */
export function extractSingleDpq1Output(tx: RpcTransaction): {
  alg: number;
  algName: 'mldsa65';
  pkHashHex: string;
  scriptHex: string;
} | null {
  let matched: {
    alg: number;
    algName: 'mldsa65';
    pkHashHex: string;
    scriptHex: string;
  } | null = null;

  for (const vout of tx.vout) {
    const scriptHex = vout.scriptPubKey?.hex;
    if (!scriptHex) continue;
    const parsed = parseDpq1OpReturn(scriptHex);
    if (!parsed.valid) continue;
    if (!isZeroValueOutput(vout)) {
      // Non-zero value DPQ1 OP_RETURN violates §2.2
      return null;
    }
    if (matched !== null) {
      // More than one DPQ1 OP_RETURN output in the same transaction violates §2.2
      return null;
    }
    matched = {
      alg: parsed.alg,
      algName: parsed.algName,
      pkHashHex: parsed.pkHashHex,
      scriptHex: parsed.scriptHex,
    };
  }

  return matched;
}

export class Dpq1ChainScanner {
  private readonly db: PqDatabase;
  private readonly rpc: DogeRpcProvider;
  private readonly startHeight: number;
  private readonly maxReorgDepth: number;
  private readonly pollIntervalMs: number;
  private readonly nowSec: () => number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(db: PqDatabase, rpc: DogeRpcProvider, options: Dpq1ScannerOptions) {
    this.db = db;
    this.rpc = rpc;
    this.startHeight = options.startHeight;
    this.maxReorgDepth = options.maxReorgDepth ?? 200;
    this.pollIntervalMs = options.pollIntervalMs ?? 15_000;
    this.nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * Synchronizes scanner from stored tip (or startHeight) up to current chain tip.
   * Detects and rolls back chain reorganizations up to maxReorgDepth (default 200 blocks).
   */
  async syncOnce(): Promise<ScanSyncResult> {
    if (this.running) {
      const tip = this.db.getTipBlock();
      const h = tip ? tip.block_height : this.startHeight - 1;
      return { fromHeight: h, toHeight: h, blocksScanned: 0, registrationsFound: 0, reorgRolledBackTo: null };
    }

    this.running = true;
    try {
      const chainTipHeight = await this.rpc.getBlockCount();
      let reorgRolledBackTo: number | null = null;

      // Step 1: Detect and roll back reorgs (up to maxReorgDepth blocks)
      const storedTip = this.db.getTipBlock();
      if (storedTip) {
        const minCheckHeight = Math.max(this.startHeight, storedTip.block_height - this.maxReorgDepth + 1);
        let checkHeight = Math.min(storedTip.block_height, chainTipHeight);

        // If chain tip shrank below storedTip, we must roll back to <= chainTipHeight
        let mismatchFound = storedTip.block_height > chainTipHeight;

        if (!mismatchFound) {
          const tipChainHash = await this.rpc.getBlockHash(storedTip.block_height);
          if (tipChainHash !== storedTip.block_hash) {
            mismatchFound = true;
          }
        }

        if (mismatchFound) {
          let forkHeight = minCheckHeight - 1;
          while (checkHeight >= minCheckHeight) {
            const stored = this.db.getBlockByHeight(checkHeight);
            if (!stored) {
              checkHeight--;
              continue;
            }
            const chainHash = await this.rpc.getBlockHash(checkHeight);
            if (chainHash === stored.block_hash) {
              forkHeight = checkHeight;
              break;
            }
            checkHeight--;
          }
          this.db.rollbackAboveHeight(forkHeight);
          reorgRolledBackTo = forkHeight;
        }
      }

      // Step 2: Scan forward from next unscanned height to chainTipHeight
      const latestAfterCheck = this.db.getTipBlock();
      const fromHeight = latestAfterCheck ? latestAfterCheck.block_height + 1 : this.startHeight;

      if (fromHeight > chainTipHeight) {
        return {
          fromHeight,
          toHeight: chainTipHeight,
          blocksScanned: 0,
          registrationsFound: 0,
          reorgRolledBackTo,
        };
      }

      let blocksScanned = 0;
      let registrationsFound = 0;

      for (let h = fromHeight; h <= chainTipHeight; h++) {
        const blockHash = await this.rpc.getBlockHash(h);
        const block = await this.rpc.getBlock(blockHash);

        // Defensive parent-hash check in case a reorg happened mid-loop
        const prevStored = this.db.getBlockByHeight(h - 1);
        if (prevStored && block.previousblockhash && block.previousblockhash !== prevStored.block_hash) {
          const rollbackTo = Math.max(this.startHeight - 1, h - 2);
          this.db.rollbackAboveHeight(rollbackTo);
          reorgRolledBackTo = rollbackTo;
          h = rollbackTo;
          continue;
        }

        const matchedTxs = await this.extractValidBlockRegistrations(block);
        this.db.saveScannedBlock(
          {
            block_height: block.height,
            block_hash: block.hash,
            prev_block_hash: block.previousblockhash ?? '',
            block_time: block.time,
          },
          matchedTxs,
          this.nowSec()
        );
        blocksScanned++;
        registrationsFound += matchedTxs.length;
      }

      return {
        fromHeight,
        toHeight: chainTipHeight,
        blocksScanned,
        registrationsFound,
        reorgRolledBackTo,
      };
    } finally {
      this.running = false;
    }
  }

  private async extractValidBlockRegistrations(
    block: RpcBlock
  ): Promise<Array<Omit<RegistryTxRow, 'created_at'>>> {
    const results: Array<Omit<RegistryTxRow, 'created_at'>> = [];

    for (let txIndex = 0; txIndex < block.tx.length; txIndex++) {
      const tx = block.tx[txIndex];
      // Skip coinbase or malformed input lists
      if (!tx.vin || tx.vin.length === 0 || tx.vin[0].coinbase !== undefined) {
        continue;
      }

      const dpq1 = extractSingleDpq1Output(tx);
      if (!dpq1) continue;

      // Verify vin[0] previous output is a single-address Dogecoin mainnet P2PKH
      const vin0 = tx.vin[0];
      if (!vin0.txid || vin0.vout === undefined || vin0.vout < 0) {
        continue;
      }

      let prevTx: RpcTransaction;
      try {
        prevTx = await this.rpc.getRawTransaction(vin0.txid);
      } catch {
        continue;
      }

      const prevOut = prevTx.vout?.[vin0.vout];
      if (!prevOut?.scriptPubKey?.hex) {
        continue;
      }

      const senderAddress = extractP2pkhAddressFromScriptPubKey(prevOut.scriptPubKey.hex);
      if (!senderAddress) {
        // Reject P2SH, multisig, non-standard vin[0] prevouts per §2.2 & §3.1
        continue;
      }

      results.push({
        txid: tx.txid.toLowerCase(),
        address: senderAddress,
        alg: dpq1.algName,
        alg_code: dpq1.alg,
        pk_hash: dpq1.pkHashHex,
        block_height: block.height,
        block_hash: block.hash,
        block_time: block.time,
        op_return_hex: dpq1.scriptHex,
        tx_index: txIndex,
      });
    }

    return results;
  }

  startPolling(onError?: (err: unknown) => void): void {
    if (this.timer) return;
    const run = async () => {
      try {
        await this.syncOnce();
      } catch (err) {
        if (onError) onError(err);
      }
    };
    void run();
    this.timer = setInterval(() => {
      void run();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stopPolling(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
