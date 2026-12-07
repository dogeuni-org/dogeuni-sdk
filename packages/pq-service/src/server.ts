import fs from 'node:fs';
import { PqAuditService } from './auditService.js';
import { PqDatabase } from './db.js';
import { createPqHttpServer } from './httpServer.js';
import {
  HttpCardinalsClient,
  HttpDogeRpcClient,
  HttpUtxoIndexClient,
  RichListEntry,
} from './providers.js';
import { Dpq1ChainScanner } from './scanner.js';
import { PqNetworkStatsService } from './statsService.js';

function loadStaticRichList(pathEnv?: string): RichListEntry[] | undefined {
  if (!pathEnv) return undefined;
  try {
    const raw = fs.readFileSync(pathEnv, 'utf8');
    const parsed = JSON.parse(raw) as Array<{ address: string; balanceKoinu?: string; balance?: string }>;
    return parsed.map((item) => ({
      address: item.address,
      balanceKoinu: item.balanceKoinu ?? item.balance ?? '0',
    }));
  } catch (err) {
    console.error('[pq-service] failed to load PQ_RICHLIST_FILE:', (err as Error).message);
    return undefined;
  }
}

export function startServerFromEnv() {
  const port = Number(process.env.PORT ?? '8090');
  const host = process.env.HOST ?? '0.0.0.0';
  const dbPath = process.env.PQ_DB_PATH ?? './pq-registry.sqlite';
  const utxoUrl = process.env.UTXO_API_URL ?? 'https://utxo.dogeuni.com';
  const cardinalsUrl = process.env.CARDINALS_API_URL ?? 'https://api.dogeuni.com';
  const rpcUrl = process.env.DOGE_RPC_URL;
  const rpcUser = process.env.DOGE_RPC_USER;
  const rpcPass = process.env.DOGE_RPC_PASS;
  const startHeight = Number(process.env.PQ_START_HEIGHT ?? '6500000');
  const scanIntervalMs = Number(process.env.PQ_SCAN_INTERVAL_MS ?? '15000');
  const statsIntervalMs = Number(process.env.PQ_STATS_INTERVAL_MS ?? '3600000');
  const richListUrl = process.env.PQ_RICHLIST_URL;
  const staticRichList = loadStaticRichList(process.env.PQ_RICHLIST_FILE);
  const trustProxy = process.env.TRUST_PROXY === 'true';

  const db = new PqDatabase(dbPath);
  const utxoProvider = new HttpUtxoIndexClient({
    baseUrl: utxoUrl,
    richListUrl,
    circulatingDoge: process.env.PQ_CIRCULATING_DOGE,
  });
  const cardinalsProvider = new HttpCardinalsClient({ baseUrl: cardinalsUrl });
  const rpc = rpcUrl
    ? new HttpDogeRpcClient({ url: rpcUrl, username: rpcUser, password: rpcPass })
    : undefined;

  const auditService = new PqAuditService({ db, utxoProvider, cardinalsProvider });
  const statsService = new PqNetworkStatsService(db, utxoProvider, rpc, {
    refreshIntervalMs: statsIntervalMs,
    staticRichList,
  });

  let scanner: Dpq1ChainScanner | undefined;
  if (rpc) {
    scanner = new Dpq1ChainScanner(db, rpc, {
      startHeight,
      maxReorgDepth: 200,
      pollIntervalMs: scanIntervalMs,
    });
    scanner.startPolling((err) => {
      console.error('[pq-scanner] sync error:', (err as Error).message);
    });
  }

  statsService.startHourlyScheduler((err) => {
    console.error('[pq-stats] refresh error:', (err as Error).message);
  });

  const server = createPqHttpServer({
    db,
    auditService,
    statsService,
    trustProxy,
  });

  server.listen(port, host, () => {
    console.log(`[pq-service] listening on http://${host}:${port} (db=${dbPath})`);
  });

  const shutdown = () => {
    scanner?.stopPolling();
    statsService.stopScheduler();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { server, db, scanner, statsService, auditService };
}

if (require.main === module) {
  startServerFromEnv();
}
