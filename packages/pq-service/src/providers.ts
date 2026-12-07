export interface FirstSpendInfo {
  txid: string;
  height: number;
  time: number;
  exposed_pubkey_hex?: string;
  exposed_pubkey_preview?: string;
  pubkey_type?: 'compressed' | 'uncompressed';
}

export interface AddressChainSummary {
  address: string;
  balanceKoinu: string;
  utxoCount: number;
  spendCount: number;
  firstSpend: FirstSpendInfo | null;
}

export interface CardinalsTokenBalance {
  tick: string;
  balance: string;
  available?: string;
  transferable?: string;
}

export interface CardinalsHoldings {
  total: number;
  items: CardinalsTokenBalance[];
}

export interface RichListEntry {
  address: string;
  balanceKoinu: string;
}

export interface RpcTxVin {
  coinbase?: string;
  txid?: string;
  vout?: number;
  scriptSig?: { hex?: string };
}

export interface RpcTxVout {
  value: number; // DOGE float in Dogecoin Core RPC
  valueKoinu?: string; // optional exact koinu string (useful in tests/mocks)
  n: number;
  scriptPubKey: {
    hex: string;
    type?: string;
    addresses?: string[];
  };
}

export interface RpcTransaction {
  txid: string;
  vin: RpcTxVin[];
  vout: RpcTxVout[];
}

export interface RpcBlock {
  hash: string;
  height: number;
  time: number;
  previousblockhash?: string;
  tx: RpcTransaction[];
}

export interface DogeRpcProvider {
  getBlockCount(): Promise<number>;
  getBlockHash(height: number): Promise<string>;
  getBlock(blockHash: string): Promise<RpcBlock>;
  getRawTransaction(txid: string): Promise<RpcTransaction>;
}

export interface UtxoAuditProvider {
  getAddressSummary(address: string): Promise<AddressChainSummary>;
  getTopRichList?(limit: number): Promise<RichListEntry[]>;
  getCirculatingDoge?(): Promise<string>;
}

export interface CardinalsProvider {
  getAddressHoldings(address: string): Promise<CardinalsHoldings>;
}

export class IndexerUnavailableError extends Error {
  readonly code = 'indexer_syncing';
  constructor(message: string) {
    super(message);
    this.name = 'IndexerUnavailableError';
  }
}

/**
 * Production JSON-RPC client for Dogecoin Core (requires txindex=1 for vin[0] prevout lookups).
 */
export class HttpDogeRpcClient implements DogeRpcProvider {
  private readonly url: string;
  private readonly authHeader?: string;
  private readonly timeoutMs: number;
  private reqId = 1;

  constructor(options: { url: string; username?: string; password?: string; timeoutMs?: number }) {
    this.url = options.url;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    if (options.username !== undefined && options.password !== undefined) {
      const token = Buffer.from(`${options.username}:${options.password}`).toString('base64');
      this.authHeader = `Basic ${token}`;
    }
  }

  private async call<T>(method: string, params: unknown[]): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.authHeader) headers.Authorization = this.authHeader;

      const res = await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '1.0', id: this.reqId++, method, params }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new IndexerUnavailableError(`Dogecoin RPC HTTP ${res.status}`);
      }
      const json = (await res.json()) as { result?: T; error?: { code: number; message: string } | null };
      if (json.error) {
        throw new IndexerUnavailableError(`Dogecoin RPC error ${json.error.code}: ${json.error.message}`);
      }
      return json.result as T;
    } catch (err) {
      if (err instanceof IndexerUnavailableError) throw err;
      throw new IndexerUnavailableError(`Dogecoin RPC request failed: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async getBlockCount(): Promise<number> {
    return this.call<number>('getblockcount', []);
  }

  async getBlockHash(height: number): Promise<string> {
    return this.call<string>('getblockhash', [height]);
  }

  async getBlock(blockHash: string): Promise<RpcBlock> {
    // Dogecoin Core 1.14.6: verbosity=2 returns full tx objects; fallback to verbosity=1 + getrawtransaction if needed
    const block = await this.call<RpcBlock | (Omit<RpcBlock, 'tx'> & { tx: string[] })>('getblock', [blockHash, 2]);
    if (block.tx.length > 0 && typeof block.tx[0] === 'string') {
      const txIds = block.tx as string[];
      const txs = await Promise.all(txIds.map((id) => this.getRawTransaction(id)));
      return {
        hash: block.hash,
        height: block.height,
        time: block.time,
        previousblockhash: block.previousblockhash,
        tx: txs,
      };
    }
    return block as RpcBlock;
  }

  async getRawTransaction(txid: string): Promise<RpcTransaction> {
    return this.call<RpcTransaction>('getrawtransaction', [txid, true]);
  }
}

/**
 * HTTP client for Blockbook / utxo.dogeuni.com style Dogecoin address indexers.
 */
export class HttpUtxoIndexClient implements UtxoAuditProvider {
  private readonly baseUrl: string;
  private readonly richListUrl?: string;
  private readonly circulatingDoge: string;
  private readonly timeoutMs: number;

  constructor(options: {
    baseUrl: string;
    richListUrl?: string;
    circulatingDoge?: string;
    timeoutMs?: number;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.richListUrl = options.richListUrl;
    this.circulatingDoge = options.circulatingDoge ?? '156800000000';
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async getAddressSummary(address: string): Promise<AddressChainSummary> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const url = `${this.baseUrl}/api/v2/address/${encodeURIComponent(address)}?details=txs&pageSize=1000`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        throw new IndexerUnavailableError(`UTXO indexer HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        balance?: string;
        utxoCount?: number;
        txs?: number;
        totalSent?: string;
        transactions?: Array<{
          txid: string;
          blockHeight?: number;
          blockTime?: number;
          vin?: Array<{ addresses?: string[]; hex?: string }>;
        }>;
      };

      const balanceKoinu = data.balance ?? '0';
      const transactions = data.transactions ?? [];
      const spends: Array<{ txid: string; height: number; time: number }> = [];

      for (const tx of transactions) {
        const spentByAddr = (tx.vin ?? []).some((v) => (v.addresses ?? []).includes(address));
        if (spentByAddr) {
          spends.push({
            txid: tx.txid,
            height: tx.blockHeight ?? 0,
            time: tx.blockTime ?? 0,
          });
        }
      }

      // Sort ascending by block height/time to find the earliest public-key exposure
      spends.sort((a, b) => (a.height !== b.height ? a.height - b.height : a.time - b.time));

      let spendCount = spends.length;
      if (spendCount === 0 && data.totalSent && BigInt(data.totalSent) > 0n) {
        spendCount = 1;
      }

      const utxoUrl = `${this.baseUrl}/api/v2/utxo/${encodeURIComponent(address)}`;
      let utxoCount = data.utxoCount ?? 0;
      if (data.utxoCount === undefined) {
        try {
          const utxoRes = await fetch(utxoUrl, { signal: controller.signal });
          if (utxoRes.ok) {
            const utxos = (await utxoRes.json()) as unknown[];
            utxoCount = Array.isArray(utxos) ? utxos.length : 0;
          }
        } catch {
          // keep fallback 0
        }
      }

      return {
        address,
        balanceKoinu,
        utxoCount,
        spendCount,
        firstSpend: spends.length > 0 ? spends[0] : null,
      };
    } catch (err) {
      if (err instanceof IndexerUnavailableError) throw err;
      throw new IndexerUnavailableError(`UTXO indexer request failed: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async getTopRichList(limit: number): Promise<RichListEntry[]> {
    if (!this.richListUrl) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.richListUrl, { signal: controller.signal });
      if (!res.ok) return [];
      const json = (await res.json()) as Array<{ address: string; balanceKoinu?: string; balance?: string }>;
      return json.slice(0, limit).map((item) => ({
        address: item.address,
        balanceKoinu: item.balanceKoinu ?? item.balance ?? '0',
      }));
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async getCirculatingDoge(): Promise<string> {
    return this.circulatingDoge;
  }
}

/**
 * HTTP client for Cardinals / DRC-20 holdings lookup (dogeuni-node compatible).
 */
export class HttpCardinalsClient implements CardinalsProvider {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(options: { baseUrl: string; timeoutMs?: number }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async getAddressHoldings(address: string): Promise<CardinalsHoldings> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/v3/drc20/address/list`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ receive_address: address, limit: 100, offset: 0 }),
        signal: controller.signal,
      });
      if (!res.ok) {
        return { total: 0, items: [] };
      }
      const json = (await res.json()) as {
        data?: Array<{ tick?: string; amt?: string; balance?: string }>;
        total?: number;
      };
      const items: CardinalsTokenBalance[] = (json.data ?? [])
        .filter((item) => item.tick && (item.amt ?? item.balance ?? '0') !== '0')
        .map((item) => ({
          tick: item.tick!,
          balance: item.amt ?? item.balance ?? '0',
        }));
      return {
        total: json.total ?? items.length,
        items,
      };
    } catch {
      return { total: 0, items: [] };
    } finally {
      clearTimeout(timer);
    }
  }
}
