import http from 'node:http';
import { AddressInfo } from 'node:net';
import {
  HttpCardinalsClient,
  HttpUtxoIndexClient,
  IndexerUnavailableError,
} from '../src/providers.js';

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    handler(req, body, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe('HttpUtxoIndexClient (utxo.dogeuni.com production contract)', () => {
  test('parses balance_units, UTXO count, and paginated spend history (earliest spend)', async () => {
    const requests: Array<{ path: string; contentType: string | undefined; params: Record<string, string> }> = [];
    const targetAddr = 'DBus3bamQjgJULBJtYXpEzDWQRwF5iwxgC';

    const mock = await startMockServer((req, body, res) => {
      const params = Object.fromEntries(new URLSearchParams(body).entries());
      requests.push({
        path: req.url ?? '',
        contentType: req.headers['content-type'],
        params,
      });

      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/getBalance') {
        res.end(
          JSON.stringify({
            balance: 11.1904045,
            balance_units: '1119040450',
            scope: { from_height: 0, to_height: 6488736, partial: false },
          })
        );
        return;
      }
      if (req.url === '/utxo') {
        res.end(
          JSON.stringify({
            amount: 11.1904045,
            amount_units: '1119040450',
            utxo: [
              { txid: 'u1', vout: 0, address: targetAddr, value: 1.0 },
              { txid: 'u2', vout: 1, address: targetAddr, value: 10.1904045 },
            ],
          })
        );
        return;
      }
      if (req.url === '/getTxByAddress') {
        const offset = Number(params.offset ?? '0');
        if (offset === 0) {
          // Page 0 (limit=2): 1 newer spend + 1 receive-only tx
          res.end(
            JSON.stringify({
              state: 2,
              tx: [
                {
                  txid: 'tx_newer_spend',
                  height: 6480000,
                  time: 1793900000,
                  vins: [{ address: targetAddr, value: 5.0 }],
                },
                {
                  txid: 'tx_receive_only',
                  height: 6470000,
                  time: 1793800000,
                  vins: [{ address: 'DOtherSenderAddress11111111111111111' }],
                },
              ],
            })
          );
          return;
        }
        // Page 1 (offset=2): earliest spend using addresses[] array
        res.end(
          JSON.stringify({
            state: 2,
            tx: [
              {
                txid: 'tx_earliest_spend',
                height: 6434378,
                time: 1793212809,
                vins: [{ addresses: [targetAddr] }],
              },
            ],
          })
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    try {
      const client = new HttpUtxoIndexClient({
        baseUrl: mock.url,
        pageSize: 2,
        maxHistoryPages: 5,
      });

      const summary = await client.getAddressSummary(targetAddr);
      expect(summary).toEqual({
        address: targetAddr,
        balanceKoinu: '1119040450',
        utxoCount: 2,
        spendCount: 2,
        firstSpend: {
          txid: 'tx_earliest_spend',
          height: 6434378,
          time: 1793212809,
        },
      });

      // Verify exact form-POST contract
      const utxoReq = requests.find((r) => r.path === '/utxo');
      expect(utxoReq).toBeDefined();
      expect(utxoReq?.contentType).toContain('application/x-www-form-urlencoded');
      expect(utxoReq?.params).toMatchObject({
        address: targetAddr,
        amount: '10000000000000',
        count: '10000000000',
        small_change: '0',
      });
    } finally {
      await mock.close();
    }
  });

  test('treats leveldb: not found on unused address as 0 balance, 0 spends, and skips /utxo', async () => {
    let utxoCalled = false;
    const mock = await startMockServer((req, _body, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/utxo') {
        utxoCalled = true;
      }
      res.end(JSON.stringify({ error: 'leveldb: not found' }));
    });

    try {
      const client = new HttpUtxoIndexClient({ baseUrl: mock.url });
      const summary = await client.getAddressSummary('DFreshUnusedAddress111111111111111');
      expect(summary).toEqual({
        address: 'DFreshUnusedAddress111111111111111',
        balanceKoinu: '0',
        utxoCount: 0,
        spendCount: 0,
        firstSpend: null,
      });
      expect(utxoCalled).toBe(false);
    } finally {
      await mock.close();
    }
  });

  test('throws IndexerUnavailableError when /getTxByAddress reports state=1 (index building)', async () => {
    const mock = await startMockServer((req, _body, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/getBalance') {
        res.end(JSON.stringify({ balance: 1.5 }));
        return;
      }
      if (req.url === '/getTxByAddress') {
        res.end(JSON.stringify({ state: 1, tx: [] }));
        return;
      }
      res.end(JSON.stringify({ utxo: [] }));
    });

    try {
      const client = new HttpUtxoIndexClient({ baseUrl: mock.url });
      await expect(client.getAddressSummary('DSyncingAddr1111111111111111111111')).rejects.toBeInstanceOf(
        IndexerUnavailableError
      );
    } finally {
      await mock.close();
    }
  });

  test('falls back cleanly from decimal balance when balance_units is omitted', async () => {
    const mock = await startMockServer((req, _body, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/getBalance') {
        res.end(JSON.stringify({ balance: 12.34567891 }));
        return;
      }
      if (req.url === '/utxo') {
        res.end(JSON.stringify({ utxo: [{ txid: 'u1', vout: 0 }] }));
        return;
      }
      res.end(JSON.stringify({ state: 2, tx: [] }));
    });

    try {
      const client = new HttpUtxoIndexClient({ baseUrl: mock.url });
      const summary = await client.getAddressSummary('DDecimalFallback111111111111111111');
      expect(summary.balanceKoinu).toBe('1234567891');
      expect(summary.utxoCount).toBe(1);
    } finally {
      await mock.close();
    }
  });
});

describe('HttpCardinalsClient (dogeuni-node POST /v3/drc20/address)', () => {
  test('calls POST /v3/drc20/address and filters non-zero DRC-20 holdings', async () => {
    let seenUrl = '';
    let seenBody: Record<string, unknown> | null = null;

    const mock = await startMockServer((req, body, res) => {
      seenUrl = req.url ?? '';
      seenBody = JSON.parse(body) as Record<string, unknown>;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          code: 200,
          msg: 'success',
          data: [
            { tick: 'CARDI', amt: '100000000' },
            { tick: 'DOGI', amt: 2500 },
            { tick: 'EMPTY', amt: '0' },
          ],
          total: 2,
        })
      );
    });

    try {
      const client = new HttpCardinalsClient({ baseUrl: mock.url });
      const holdings = await client.getAddressHoldings('DBus3bamQjgJULBJtYXpEzDWQRwF5iwxgC');

      expect(seenUrl).toBe('/v3/drc20/address');
      expect(seenBody).toEqual({
        receive_address: 'DBus3bamQjgJULBJtYXpEzDWQRwF5iwxgC',
        limit: 100,
        offset: 0,
      });
      expect(holdings).toEqual({
        total: 2,
        items: [
          { tick: 'CARDI', balance: '100000000' },
          { tick: 'DOGI', balance: '2500' },
        ],
      });
    } finally {
      await mock.close();
    }
  });

  test('returns empty holdings on non-200 envelope code or HTTP error', async () => {
    const mock = await startMockServer((_req, _body, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 500, msg: 'internal error', data: null, total: 0 }));
    });

    try {
      const client = new HttpCardinalsClient({ baseUrl: mock.url });
      const holdings = await client.getAddressHoldings('DBus3bamQjgJULBJtYXpEzDWQRwF5iwxgC');
      expect(holdings).toEqual({ total: 0, items: [] });
    } finally {
      await mock.close();
    }
  });
});
