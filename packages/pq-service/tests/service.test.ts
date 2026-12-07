import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import {
  AddressChainSummary,
  buildDpq1OpReturn,
  CardinalsHoldings,
  CardinalsProvider,
  createPqHttpServer,
  decodeBase58Check,
  DogeRpcProvider,
  Dpq1ChainScanner,
  encodeDogeP2pkhAddress,
  encodeDogeP2shAddress,
  IndexerUnavailableError,
  parseDpq1OpReturn,
  PqAuditService,
  PqDatabase,
  PqNetworkStatsService,
  RichListEntry,
  RpcBlock,
  RpcTransaction,
  sha256Hex,
  SlidingWindowRateLimiter,
  UtxoAuditProvider,
  verifyMlDsa65PopSignature,
} from '../src';

const VECTORS_PATH =
  process.env.PQ_VECTORS_PATH ??
  '/Users/dogesong/Documents/workspace/dogeuni-node/docs/testdata/pq_registry_vectors.json';

const vectors = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8')) as {
  key_vectors: Array<{
    name: string;
    dogecoin_address: string;
    alg: string;
    pk_b64: string;
    pk_hash_hex: string;
    op_return_script_hex: string;
    pop_timestamp: number;
    pop_sig_b64: string;
  }>;
};

function p2pkhScriptHexForAddress(address: string): string {
  const payload = decodeBase58Check(address);
  if (!payload || payload.length !== 21) throw new Error(`Invalid address: ${address}`);
  return `76a914${payload.subarray(1, 21).toString('hex')}88ac`;
}

function p2shScriptHexForHash160(hash160Hex: string): string {
  return `a914${hash160Hex}87`;
}

function flipOneBitInBase64(b64: string, byteIndex: number = 12): string {
  const buf = Buffer.from(b64, 'base64');
  buf[byteIndex] ^= 0x01;
  return buf.toString('base64');
}

class MockDogeRpc implements DogeRpcProvider {
  blocksByHeight = new Map<number, RpcBlock>();
  blocksByHash = new Map<string, RpcBlock>();
  txs = new Map<string, RpcTransaction>();
  tipHeight = 0;

  addPrevTx(tx: RpcTransaction): void {
    this.txs.set(tx.txid, tx);
  }

  setBlock(block: RpcBlock): void {
    this.blocksByHeight.set(block.height, block);
    this.blocksByHash.set(block.hash, block);
    for (const tx of block.tx) {
      this.txs.set(tx.txid, tx);
    }
    if (block.height > this.tipHeight) {
      this.tipHeight = block.height;
    }
  }

  async getBlockCount(): Promise<number> {
    return this.tipHeight;
  }

  async getBlockHash(height: number): Promise<string> {
    const b = this.blocksByHeight.get(height);
    if (!b) throw new Error(`Block not found at height ${height}`);
    return b.hash;
  }

  async getBlock(blockHash: string): Promise<RpcBlock> {
    const b = this.blocksByHash.get(blockHash);
    if (!b) throw new Error(`Block not found for hash ${blockHash}`);
    return b;
  }

  async getRawTransaction(txid: string): Promise<RpcTransaction> {
    const tx = this.txs.get(txid);
    if (!tx) throw new Error(`Tx not found: ${txid}`);
    return tx;
  }
}

class MockUtxoProvider implements UtxoAuditProvider {
  summaries = new Map<string, AddressChainSummary>();
  richList: RichListEntry[] = [];
  circulatingDoge = '100000000000'; // 100B DOGE for easy percentage checks
  failNext = false;

  async getAddressSummary(address: string): Promise<AddressChainSummary> {
    if (this.failNext) {
      this.failNext = false;
      throw new IndexerUnavailableError('UTXO backend temporarily syncing');
    }
    return (
      this.summaries.get(address) ?? {
        address,
        balanceKoinu: '0',
        utxoCount: 0,
        spendCount: 0,
        firstSpend: null,
      }
    );
  }

  async getTopRichList(limit: number): Promise<RichListEntry[]> {
    return this.richList.slice(0, limit);
  }

  async getCirculatingDoge(): Promise<string> {
    return this.circulatingDoge;
  }
}

class MockCardinalsProvider implements CardinalsProvider {
  holdings = new Map<string, CardinalsHoldings>();

  async getAddressHoldings(address: string): Promise<CardinalsHoldings> {
    return this.holdings.get(address) ?? { total: 0, items: [] };
  }
}

async function httpRequest(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers?: Record<string, string>
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> {
  return new Promise((resolve, reject) => {
    const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
    const reqHeaders: Record<string, string> = { ...headers };
    if (bodyStr !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(bodyStr).toString();
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: JSON.parse(text),
          });
        });
      }
    );
    req.on('error', reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

describe('DPQ1 Chain Scanner: validation, key rotation history, and 200-block reorg rollback', () => {
  const vec0 = vectors.key_vectors[0];
  const vec1 = vectors.key_vectors[1];

  test('indexes valid DPQ1 tx, ignores P2SH vin[0] / multi-DPQ1 / non-zero OP_RETURN, and tracks first_registered_height across rotations', async () => {
    const db = new PqDatabase(':memory:');
    const rpc = new MockDogeRpc();

    // Funding UTXOs
    rpc.addPrevTx({
      txid: 'aa'.repeat(32),
      vin: [],
      vout: [{ value: 10, n: 0, scriptPubKey: { hex: p2pkhScriptHexForAddress(vec0.dogecoin_address) } }],
    });
    rpc.addPrevTx({
      txid: 'bb'.repeat(32),
      vin: [],
      vout: [{ value: 10, n: 0, scriptPubKey: { hex: p2shScriptHexForHash160('11'.repeat(20)) } }],
    });

    const rotatedPkHash = 'cc'.repeat(32);
    const rotatedScript = buildDpq1OpReturn(rotatedPkHash);

    // Block 1000: valid DPQ1 registration #1 + invalid P2SH vin[0] + invalid non-zero value + invalid 2-DPQ1
    rpc.setBlock({
      hash: '00'.repeat(30) + '1000',
      height: 1000,
      time: 1796560100,
      previousblockhash: '00'.repeat(30) + '0999',
      tx: [
        // coinbase
        { txid: 'c0'.repeat(32), vin: [{ coinbase: '01' }], vout: [] },
        // VALID registration #1
        {
          txid: '11'.repeat(32),
          vin: [{ txid: 'aa'.repeat(32), vout: 0 }],
          vout: [
            { value: 0, n: 0, scriptPubKey: { hex: vec0.op_return_script_hex } },
            { value: 9.98, n: 1, scriptPubKey: { hex: p2pkhScriptHexForAddress(vec0.dogecoin_address) } },
          ],
        },
        // INVALID: vin[0] prevout is P2SH (not P2PKH)
        {
          txid: '22'.repeat(32),
          vin: [{ txid: 'bb'.repeat(32), vout: 0 }],
          vout: [{ value: 0, n: 0, scriptPubKey: { hex: vec1.op_return_script_hex } }],
        },
        // INVALID: non-zero OP_RETURN value
        {
          txid: '33'.repeat(32),
          vin: [{ txid: 'aa'.repeat(32), vout: 0 }],
          vout: [{ value: 0.001, n: 0, scriptPubKey: { hex: vec1.op_return_script_hex } }],
        },
        // INVALID: two DPQ1 outputs in one transaction
        {
          txid: '44'.repeat(32),
          vin: [{ txid: 'aa'.repeat(32), vout: 0 }],
          vout: [
            { value: 0, n: 0, scriptPubKey: { hex: vec0.op_return_script_hex } },
            { value: 0, n: 1, scriptPubKey: { hex: rotatedScript } },
          ],
        },
      ],
    });

    // Block 1001: key rotation #2 for same address vec0
    rpc.setBlock({
      hash: '00'.repeat(30) + '1001',
      height: 1001,
      time: 1796560160,
      previousblockhash: '00'.repeat(30) + '1000',
      tx: [
        { txid: 'c1'.repeat(32), vin: [{ coinbase: '01' }], vout: [] },
        {
          txid: '55'.repeat(32),
          vin: [{ txid: 'aa'.repeat(32), vout: 0 }],
          vout: [{ value: 0, n: 0, scriptPubKey: { hex: rotatedScript } }],
        },
      ],
    });

    const scanner = new Dpq1ChainScanner(db, rpc, { startHeight: 1000, maxReorgDepth: 200 });
    const syncRes = await scanner.syncOnce();

    expect(syncRes.blocksScanned).toBe(2);
    expect(syncRes.registrationsFound).toBe(2);

    const history = db.getAddressTxHistory(vec0.dogecoin_address);
    expect(history).toHaveLength(2);
    expect(history[0].txid).toBe('11'.repeat(32));
    expect(history[1].txid).toBe('55'.repeat(32));

    const summary = db.getAddressRegistrySummary(vec0.dogecoin_address, 1005);
    expect(summary.registered).toBe(true);
    expect(summary.txid).toBe('55'.repeat(32)); // latest confirmed
    expect(summary.pk_hash).toBe(rotatedPkHash);
    expect(summary.block_height).toBe(1001);
    expect(summary.first_registered_height).toBe(1000); // earliest preserved!
    expect(summary.confirmations).toBe(5);
    expect(summary.registration_count).toBe(2);

    db.close();
  });

  test('detects and rolls back deep reorg within 200-block window', async () => {
    const db = new PqDatabase(':memory:');
    const rpc = new MockDogeRpc();

    rpc.addPrevTx({
      txid: 'aa'.repeat(32),
      vin: [],
      vout: [{ value: 10, n: 0, scriptPubKey: { hex: p2pkhScriptHexForAddress(vec0.dogecoin_address) } }],
    });
    rpc.addPrevTx({
      txid: 'dd'.repeat(32),
      vin: [],
      vout: [{ value: 10, n: 0, scriptPubKey: { hex: p2pkhScriptHexForAddress(vec1.dogecoin_address) } }],
    });

    // Build initial chain heights 1000..1180 (181 blocks, within 200-block rollback depth)
    for (let h = 1000; h <= 1180; h++) {
      const txs: RpcTransaction[] = [{ txid: `cb${h}`.padEnd(64, '0'), vin: [{ coinbase: '01' }], vout: [] }];
      if (h === 1005) {
        // Pre-fork registration (should survive reorg at fork 1010)
        txs.push({
          txid: 'a1'.repeat(32),
          vin: [{ txid: 'aa'.repeat(32), vout: 0 }],
          vout: [{ value: 0, n: 0, scriptPubKey: { hex: vec0.op_return_script_hex } }],
        });
      }
      if (h === 1150) {
        // Post-fork registration on stale chain (must be rolled back!)
        txs.push({
          txid: 'b2'.repeat(32),
          vin: [{ txid: 'dd'.repeat(32), vout: 0 }],
          vout: [{ value: 0, n: 0, scriptPubKey: { hex: vec1.op_return_script_hex } }],
        });
      }
      rpc.setBlock({
        hash: `old_${h}`.padEnd(64, '0'),
        height: h,
        time: 1796560000 + (h - 1000) * 60,
        previousblockhash: h === 1000 ? 'genesis'.padEnd(64, '0') : `old_${h - 1}`.padEnd(64, '0'),
        tx: txs,
      });
    }

    const scanner = new Dpq1ChainScanner(db, rpc, { startHeight: 1000, maxReorgDepth: 200 });
    await scanner.syncOnce();

    expect(db.getAddressRegistrySummary(vec0.dogecoin_address, 1180).registered).toBe(true);
    expect(db.getAddressRegistrySummary(vec1.dogecoin_address, 1180).registered).toBe(true);

    // Reorg: fork at height 1010 (170 blocks deep); replace heights 1011..1182 with new canonical blocks
    for (let h = 1011; h <= 1182; h++) {
      const txs: RpcTransaction[] = [{ txid: `ncb${h}`.padEnd(64, '0'), vin: [{ coinbase: '01' }], vout: [] }];
      if (h === 1015) {
        // New canonical registration on winning chain
        txs.push({
          txid: 'e3'.repeat(32),
          vin: [{ txid: 'aa'.repeat(32), vout: 0 }],
          vout: [{ value: 0, n: 0, scriptPubKey: { hex: buildDpq1OpReturn('ef'.repeat(32)) } }],
        });
      }
      rpc.setBlock({
        hash: `new_${h}`.padEnd(64, '0'),
        height: h,
        time: 1796560000 + (h - 1000) * 60,
        previousblockhash: h === 1011 ? `old_1010`.padEnd(64, '0') : `new_${h - 1}`.padEnd(64, '0'),
        tx: txs,
      });
    }

    const res = await scanner.syncOnce();
    expect(res.reorgRolledBackTo).toBe(1010);
    expect(res.toHeight).toBe(1182);

    // Stale registration at 1150 for vec1 was rolled back
    expect(db.getAddressRegistrySummary(vec1.dogecoin_address, 1182).registered).toBe(false);
    // Pre-fork registration at 1005 survived AND new canonical registration at 1015 was indexed
    const vec0Summary = db.getAddressRegistrySummary(vec0.dogecoin_address, 1182);
    expect(vec0Summary.registered).toBe(true);
    expect(vec0Summary.first_registered_height).toBe(1005);
    expect(vec0Summary.block_height).toBe(1015);
    expect(vec0Summary.txid).toBe('e3'.repeat(32));

    db.close();
  });
});

describe('HTTP API end-to-end: /v1/pq/audit, /v1/pq/stats, /v1/pq/proof, /v1/pq/registry/list, /v1/pq/cert', () => {
  const vec0 = vectors.key_vectors[0];
  const vec1 = vectors.key_vectors[1];

  const unexposedAddr = encodeDogeP2pkhAddress(Buffer.alloc(20, 0x11));
  const emptyExposedAddr = encodeDogeP2pkhAddress(Buffer.alloc(20, 0x22));
  const highExposedCardinalsAddr = encodeDogeP2pkhAddress(Buffer.alloc(20, 0x33));
  const p2shAddr = encodeDogeP2shAddress(Buffer.alloc(20, 0x44));

  let db: PqDatabase;
  let rpc: MockDogeRpc;
  let utxo: MockUtxoProvider;
  let cardinals: MockCardinalsProvider;
  let statsService: PqNetworkStatsService;
  let server: http.Server;
  let port: number;
  let currentNowSec = vec0.pop_timestamp;

  beforeAll(async () => {
    db = new PqDatabase(':memory:');
    rpc = new MockDogeRpc();
    utxo = new MockUtxoProvider();
    cardinals = new MockCardinalsProvider();

    // Populate UTXO summaries for all 4 risk levels + P2SH + rich list
    utxo.summaries.set(unexposedAddr, {
      address: unexposedAddr,
      balanceKoinu: '500000000000', // 5,000 DOGE
      utxoCount: 2,
      spendCount: 0,
      firstSpend: null,
    });
    utxo.summaries.set(emptyExposedAddr, {
      address: emptyExposedAddr,
      balanceKoinu: '0',
      utxoCount: 0,
      spendCount: 3,
      firstSpend: { txid: '12'.repeat(32), height: 4000000, time: 1700000000 },
    });
    utxo.summaries.set(highExposedCardinalsAddr, {
      address: highExposedCardinalsAddr,
      balanceKoinu: '0',
      utxoCount: 0,
      spendCount: 2,
      firstSpend: { txid: '13'.repeat(32), height: 5000000, time: 1750000000 },
    });
    cardinals.holdings.set(highExposedCardinalsAddr, {
      total: 1,
      items: [{ tick: 'CARDI', balance: '10000' }],
    });
    utxo.summaries.set(vec0.dogecoin_address, {
      address: vec0.dogecoin_address,
      balanceKoinu: '1000000000000000000', // 10B DOGE (Top 1 rich address)
      utxoCount: 5,
      spendCount: 7,
      firstSpend: { txid: '14'.repeat(32), height: 5500000, time: 1760000000 },
    });
    utxo.summaries.set(vec1.dogecoin_address, {
      address: vec1.dogecoin_address,
      balanceKoinu: '500000000000000000', // 5B DOGE (Top 2 rich address)
      utxoCount: 4,
      spendCount: 2,
      firstSpend: { txid: '15'.repeat(32), height: 5600000, time: 1765000000 },
    });
    utxo.summaries.set(p2shAddr, {
      address: p2shAddr,
      balanceKoinu: '25000000000', // 250 DOGE
      utxoCount: 1,
      spendCount: 0,
      firstSpend: null,
    });

    // Rich list: 6 addresses (5 exposed in Top 5? No: vec0 exposed 10B, vec1 exposed 5B, unexposedAddr unexposed 5k, plus 3 more)
    const rich6 = encodeDogeP2pkhAddress(Buffer.alloc(20, 0x55));
    utxo.summaries.set(rich6, {
      address: rich6,
      balanceKoinu: '100000000000000000', // 1B DOGE (rank #6, exposed -> included in top100 but NOT top5)
      utxoCount: 1,
      spendCount: 1,
      firstSpend: { txid: '16'.repeat(32), height: 5700000, time: 1766000000 },
    });
    const unexposedWhale = encodeDogeP2pkhAddress(Buffer.alloc(20, 0x66));
    utxo.summaries.set(unexposedWhale, {
      address: unexposedWhale,
      balanceKoinu: '400000000000000000', // 4B DOGE unexposed
      utxoCount: 1,
      spendCount: 0,
      firstSpend: null,
    });
    const unexposedWhale2 = encodeDogeP2pkhAddress(Buffer.alloc(20, 0x67));
    utxo.summaries.set(unexposedWhale2, {
      address: unexposedWhale2,
      balanceKoinu: '300000000000000000', // 3B DOGE unexposed
      utxoCount: 1,
      spendCount: 0,
      firstSpend: null,
    });
    const unexposedWhale3 = encodeDogeP2pkhAddress(Buffer.alloc(20, 0x68));
    utxo.summaries.set(unexposedWhale3, {
      address: unexposedWhale3,
      balanceKoinu: '200000000000000000', // 2B DOGE unexposed
      utxoCount: 1,
      spendCount: 0,
      firstSpend: null,
    });

    utxo.richList = [
      { address: vec0.dogecoin_address, balanceKoinu: '1000000000000000000' }, // #1 exposed 10B
      { address: vec1.dogecoin_address, balanceKoinu: '500000000000000000' },  // #2 exposed 5B
      { address: unexposedWhale, balanceKoinu: '400000000000000000' },         // #3 unexposed 4B
      { address: unexposedWhale2, balanceKoinu: '300000000000000000' },        // #4 unexposed 3B
      { address: unexposedWhale3, balanceKoinu: '200000000000000000' },        // #5 unexposed 2B
      { address: rich6, balanceKoinu: '100000000000000000' },                  // #6 exposed 1B
    ];

    // Confirm on-chain DPQ1 registrations for vec0 (block 6501234) and vec1 (block 6501235)
    rpc.addPrevTx({
      txid: 'f0'.repeat(32),
      vin: [],
      vout: [{ value: 100, n: 0, scriptPubKey: { hex: p2pkhScriptHexForAddress(vec0.dogecoin_address) } }],
    });
    rpc.addPrevTx({
      txid: 'f1'.repeat(32),
      vin: [],
      vout: [{ value: 100, n: 0, scriptPubKey: { hex: p2pkhScriptHexForAddress(vec1.dogecoin_address) } }],
    });
    rpc.setBlock({
      hash: '00'.repeat(28) + '65012340',
      height: 6501234,
      time: 1796560120,
      previousblockhash: '00'.repeat(28) + '65012330',
      tx: [
        { txid: 'c0'.repeat(32), vin: [{ coinbase: '01' }], vout: [] },
        {
          txid: 'a0'.repeat(32),
          vin: [{ txid: 'f0'.repeat(32), vout: 0 }],
          vout: [{ value: 0, n: 0, scriptPubKey: { hex: vec0.op_return_script_hex } }],
        },
      ],
    });
    rpc.setBlock({
      hash: '00'.repeat(28) + '65012350',
      height: 6501235,
      time: 1796560180,
      previousblockhash: '00'.repeat(28) + '65012340',
      tx: [
        { txid: 'c1'.repeat(32), vin: [{ coinbase: '01' }], vout: [] },
        {
          txid: 'a1'.repeat(32),
          vin: [{ txid: 'f1'.repeat(32), vout: 0 }],
          vout: [{ value: 0, n: 0, scriptPubKey: { hex: vec1.op_return_script_hex } }],
        },
      ],
    });

    const scanner = new Dpq1ChainScanner(db, rpc, { startHeight: 6501234 });
    await scanner.syncOnce();

    const auditService = new PqAuditService({ db, utxoProvider: utxo, cardinalsProvider: cardinals });
    statsService = new PqNetworkStatsService(db, utxo, rpc, { nowSec: () => currentNowSec });
    await statsService.refreshNow();

    server = createPqHttpServer({
      db,
      auditService,
      statsService,
      proofRateLimiter: new SlidingWindowRateLimiter({
        maxRequests: 20,
        windowMs: 60_000,
        nowMs: () => currentNowSec * 1000,
      }),
      nowSec: () => currentNowSec,
      trustProxy: true,
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  test('GET /v1/pq/audit rejects invalid / BTC addresses with 400 invalid_address', async () => {
    const r1 = await httpRequest(port, 'GET', '/v1/pq/audit?address=not_an_address');
    expect(r1.status).toBe(400);
    expect(r1.json.error.code).toBe('invalid_address');

    // Bitcoin mainnet P2PKH address must be rejected on Dogecoin mainnet
    const r2 = await httpRequest(port, 'GET', '/v1/pq/audit?address=1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa');
    expect(r2.status).toBe(400);
    expect(r2.json.error.code).toBe('invalid_address');
  });

  test('GET /v1/pq/audit distinguishes p2pkh/p2sh and classifies all 4 risk_levels per §3.1', async () => {
    // 1. safe_unexposed (p2pkh)
    const safe = await httpRequest(port, 'GET', `/v1/pq/audit?address=${unexposedAddr}`);
    expect(safe.status).toBe(200);
    expect(safe.json.code).toBe(200);
    expect(safe.json.data.addr_type).toBe('p2pkh');
    expect(safe.json.data.exposed).toBe(false);
    expect(safe.json.data.risk_level).toBe('safe_unexposed');
    expect(safe.json.data.first_spend).toBeNull();

    // 2. low_empty_exposed (exposed, 0 DOGE, 0 Cardinals)
    const low = await httpRequest(port, 'GET', `/v1/pq/audit?address=${emptyExposedAddr}`);
    expect(low.status).toBe(200);
    expect(low.json.data.exposed).toBe(true);
    expect(low.json.data.risk_level).toBe('low_empty_exposed');
    expect(low.json.data.first_spend.txid).toBe('12'.repeat(32));

    // 3. high_exposed (exposed, 0 DOGE but has Cardinals DRC-20 holdings, unregistered)
    const high = await httpRequest(port, 'GET', `/v1/pq/audit?address=${highExposedCardinalsAddr}`);
    expect(high.status).toBe(200);
    expect(high.json.data.exposed).toBe(true);
    expect(high.json.data.risk_level).toBe('high_exposed');
    expect(high.json.data.cardinals_tokens.total).toBe(1);
    expect(high.json.data.cardinals_reuse_warning).toBe(true);

    // 4. medium_exposed (exposed, has balance, confirmed DPQ1 registration)
    const med = await httpRequest(port, 'GET', `/v1/pq/audit?address=${vec0.dogecoin_address}`);
    expect(med.status).toBe(200);
    expect(med.json.data.exposed).toBe(true);
    expect(med.json.data.risk_level).toBe('medium_exposed');
    expect(med.json.data.registry.registered).toBe(true);
    expect(med.json.data.registry.txid).toBe('a0'.repeat(32));

    // 5. P2SH recognition
    const p2sh = await httpRequest(port, 'GET', `/v1/pq/audit?address=${p2shAddr}`);
    expect(p2sh.status).toBe(200);
    expect(p2sh.json.data.addr_type).toBe('p2sh');
    expect(p2sh.json.data.addr_type_note).toBeTruthy();
  });

  test('GET /v1/pq/audit returns 503 indexer_syncing when upstream UTXO indexer fails', async () => {
    utxo.failNext = true;
    const res = await httpRequest(port, 'GET', `/v1/pq/audit?address=${unexposedAddr}`);
    expect(res.status).toBe(503);
    expect(res.json.error.code).toBe('indexer_syncing');
  });

  test('GET /v1/pq/stats returns Cache-Control: public, max-age=60, exact Top5/Top100 exposure, null full_chain_exposed_pct, and registry totals', async () => {
    const res = await httpRequest(port, 'GET', '/v1/pq/stats');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=60');

    const d = res.json.data;
    expect(d.circulating_doge).toBe('100000000000');
    // Top 5 exposed: vec0 (10B) + vec1 (5B) = 15B (15%)
    expect(d.top5_exposed_doge).toBe('15000000000');
    expect(d.top5_exposed_pct).toBe(15);
    // Top 100 exposed: 15B + rich6 (1B) = 16B (16%)
    expect(d.top100_exposed_doge).toBe('16000000000');
    expect(d.top100_exposed_pct).toBe(16);
    expect(d.full_chain_exposed_pct).toBeNull();
    expect(d.scope_note).toContain('NOT full-chain total');
    expect(d.registered_addresses).toBe(2);
    expect(d.registered_doge_total).toBe('15000000000');
    expect(d.tip_height).toBe(6501235);
  });

  test('POST /v1/pq/proof accepts both valid vectors and rejects 1-bit tampered sig/pk with 400 invalid_proof', async () => {
    // 1-bit tampered pop_sig_b64 -> 400 invalid_proof
    const badSig = await httpRequest(
      port,
      'POST',
      '/v1/pq/proof',
      {
        address: vec0.dogecoin_address,
        alg: vec0.alg,
        pk_b64: vec0.pk_b64,
        pk_hash: vec0.pk_hash_hex,
        pop_timestamp: vec0.pop_timestamp,
        pop_sig_b64: flipOneBitInBase64(vec0.pop_sig_b64, 100),
      },
      { 'X-Forwarded-For': '10.0.0.1' }
    );
    expect(badSig.status).toBe(400);
    expect(badSig.json.error.code).toBe('invalid_proof');

    // 1-bit tampered pk_b64 -> 400 invalid_proof
    const badPk = await httpRequest(
      port,
      'POST',
      '/v1/pq/proof',
      {
        address: vec0.dogecoin_address,
        alg: vec0.alg,
        pk_b64: flipOneBitInBase64(vec0.pk_b64, 5),
        pk_hash: vec0.pk_hash_hex,
        pop_timestamp: vec0.pop_timestamp,
        pop_sig_b64: vec0.pop_sig_b64,
      },
      { 'X-Forwarded-For': '10.0.0.2' }
    );
    expect(badPk.status).toBe(400);
    expect(badPk.json.error.code).toBe('invalid_proof');

    // Valid vec0 submission -> 200
    const ok0 = await httpRequest(
      port,
      'POST',
      '/v1/pq/proof',
      {
        address: vec0.dogecoin_address,
        alg: vec0.alg,
        pk_b64: vec0.pk_b64,
        pk_hash: vec0.pk_hash_hex,
        pop_timestamp: vec0.pop_timestamp,
        pop_sig_b64: vec0.pop_sig_b64,
        txid: 'a0'.repeat(32),
      },
      { 'X-Forwarded-For': '10.0.0.3' }
    );
    expect(ok0.status).toBe(200);
    expect(ok0.json.data.verified).toBe(true);
    expect(ok0.json.data.onchain_registered).toBe(true);
    expect(ok0.json.data.block_height).toBe(6501234);

    // Valid vec1 submission (timestamp within 15 min of currentNowSec) -> 200
    const ok1 = await httpRequest(
      port,
      'POST',
      '/v1/pq/proof',
      {
        address: vec1.dogecoin_address,
        alg: vec1.alg,
        pk_b64: vec1.pk_b64,
        pk_hash: vec1.pk_hash_hex,
        pop_timestamp: vec1.pop_timestamp,
        pop_sig_b64: vec1.pop_sig_b64,
      },
      { 'X-Forwarded-For': '10.0.0.4' }
    );
    expect(ok1.status).toBe(200);
    expect(ok1.json.data.verified).toBe(true);
  });

  test('GET /v1/pq/registry/list returns confirmed registrations with verified_pop and balances', async () => {
    const res = await httpRequest(port, 'GET', '/v1/pq/registry/list?offset=0&limit=10');
    expect(res.status).toBe(200);
    expect(res.json.data.total).toBe(2);
    expect(res.json.data.items).toHaveLength(2);
    expect(res.json.data.items[0].address).toBe(vec1.dogecoin_address);
    expect(res.json.data.items[0].verified_pop).toBe(true);
    expect(res.json.data.items[1].address).toBe(vec0.dogecoin_address);
    expect(res.json.data.items[1].verified_pop).toBe(true);
  });

  test('GET /v1/pq/cert exports §2.4 offline-verifiable JSON cert (and 404 when unregistered)', async () => {
    // Unregistered -> 404 not_found
    const missing = await httpRequest(port, 'GET', `/v1/pq/cert?address=${unexposedAddr}`);
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe('not_found');

    // Full cert with PoP for vec0
    const res = await httpRequest(
      port,
      'GET',
      `/v1/pq/cert?address=${vec0.dogecoin_address}&txid=${'a0'.repeat(32)}`
    );
    expect(res.status).toBe(200);
    const cert = res.json.data;
    expect(cert.schema).toBe('dogeuni-pq-cert-v1');
    expect(cert.network).toBe('dogecoin-mainnet');
    expect(cert.address).toBe(vec0.dogecoin_address);
    expect(cert.alg).toBe('mldsa65');
    expect(cert.pk_b64).toBe(vec0.pk_b64);
    expect(cert.pk_hash).toBe(vec0.pk_hash_hex);
    expect(cert.pop_timestamp).toBe(vec0.pop_timestamp);
    expect(cert.pop_sig_b64).toBe(vec0.pop_sig_b64);
    expect(cert.txid).toBe('a0'.repeat(32));
    expect(cert.block_height).toBe(6501234);
    expect(cert.op_return_hex).toBe(vec0.op_return_script_hex);
    expect(cert.cert_level).toBe('full_with_pop');

    // Independent offline verification using only the exported JSON certificate!
    const parsedOpReturn = parseDpq1OpReturn(cert.op_return_hex);
    expect(parsedOpReturn.valid).toBe(true);
    if (parsedOpReturn.valid) {
      expect(parsedOpReturn.pkHashHex).toBe(cert.pk_hash);
    }
    const pkBytes = Buffer.from(cert.pk_b64, 'base64');
    expect(sha256Hex(pkBytes)).toBe(cert.pk_hash);
    expect(
      verifyMlDsa65PopSignature({
        publicKey: pkBytes,
        signature: Buffer.from(cert.pop_sig_b64, 'base64'),
        address: cert.address,
        pkHashHex: cert.pk_hash,
        timestampUnixSec: cert.pop_timestamp,
      })
    ).toBe(true);

    // On-chain-only cert when registration exists without PoP proof
    const noPopAddr = encodeDogeP2pkhAddress(Buffer.alloc(20, 0x99));
    const noPopPkHash = '99'.repeat(32);
    db.saveScannedBlock(
      {
        block_height: 6501236,
        block_hash: '00'.repeat(28) + '65012360',
        prev_block_hash: '00'.repeat(28) + '65012350',
        block_time: 1796560240,
      },
      [
        {
          txid: '99'.repeat(32),
          address: noPopAddr,
          alg: 'mldsa65',
          alg_code: 1,
          pk_hash: noPopPkHash,
          block_height: 6501236,
          block_hash: '00'.repeat(28) + '65012360',
          block_time: 1796560240,
          op_return_hex: buildDpq1OpReturn(noPopPkHash),
          tx_index: 1,
        },
      ]
    );
    const onchainOnly = await httpRequest(port, 'GET', `/v1/pq/cert?address=${noPopAddr}`);
    expect(onchainOnly.status).toBe(200);
    expect(onchainOnly.json.data.cert_level).toBe('onchain_only');
    expect(onchainOnly.json.data.pk_hash).toBe(noPopPkHash);
    expect(onchainOnly.json.data.pk_b64).toBeUndefined();
    expect(onchainOnly.json.data.pop_sig_b64).toBeUndefined();
  });

  test('POST /v1/pq/proof enforces per-IP 20 requests/minute rate limit with 429 + Retry-After', async () => {
    const rateIp = '198.51.100.77';
    for (let i = 0; i < 20; i++) {
      const r = await httpRequest(
        port,
        'POST',
        '/v1/pq/proof',
        { address: 'bad' },
        { 'X-Forwarded-For': rateIp }
      );
      expect(r.status).toBe(400);
    }

    // 21st request from same IP within the same minute -> 429 rate_limit_exceeded
    const limited = await httpRequest(
      port,
      'POST',
      '/v1/pq/proof',
      { address: 'bad' },
      { 'X-Forwarded-For': rateIp }
    );
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe('rate_limit_exceeded');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    // A different IP is unaffected
    const otherIp = await httpRequest(
      port,
      'POST',
      '/v1/pq/proof',
      { address: 'bad' },
      { 'X-Forwarded-For': '198.51.100.88' }
    );
    expect(otherIp.status).toBe(400);
  });
});
