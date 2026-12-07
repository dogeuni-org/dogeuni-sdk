import { DatabaseSync } from 'node:sqlite';

export interface RegistryTxRow {
  txid: string;
  address: string;
  alg: string;
  alg_code: number;
  pk_hash: string;
  block_height: number;
  block_hash: string;
  block_time: number;
  op_return_hex: string;
  tx_index: number;
  created_at: number;
}

export interface RegistryProofRow {
  pk_hash: string;
  address: string;
  alg: string;
  pk_b64: string;
  pop_sig_b64: string;
  pop_timestamp: number;
  txid: string | null;
  verified: number;
  created_at: number;
  updated_at: number;
}

export interface ScannerBlockRow {
  block_height: number;
  block_hash: string;
  prev_block_hash: string;
  block_time: number;
  scanned_at: number;
}

export interface NetworkStatsSnapshotRow {
  circulating_doge: string;
  top5_exposed_doge: string;
  top5_exposed_pct: number;
  top100_exposed_doge: string;
  top100_exposed_pct: number;
  full_chain_exposed_pct: number | null;
  top5_sample_size: number;
  top100_sample_size: number;
  scope_note: string;
  tip_height: number;
  updated_at: number;
}

export interface AddressRegistrySummary {
  registered: boolean;
  status: 'confirmed' | 'proof_submitted' | 'unregistered';
  pk_hash: string | null;
  alg: string | null;
  txid: string | null;
  block_height: number | null;
  block_hash: string | null;
  block_time: number | null;
  confirmations: number;
  first_registered_height: number | null;
  registration_count: number;
  has_pop_proof: boolean;
  op_return_hex: string | null;
}

export interface RegistryListRow {
  address: string;
  alg: string;
  pk_hash: string;
  txid: string;
  block_height: number;
  block_hash: string;
  block_time: number;
  first_registered_height: number;
  doge_balance_koinu: string;
  verified_pop: boolean;
}

export class PqDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = ':memory:') {
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pq_registry_tx (
        txid TEXT PRIMARY KEY,
        address TEXT NOT NULL,
        alg TEXT NOT NULL,
        alg_code INTEGER NOT NULL,
        pk_hash TEXT NOT NULL,
        block_height INTEGER NOT NULL,
        block_hash TEXT NOT NULL,
        block_time INTEGER NOT NULL,
        op_return_hex TEXT NOT NULL,
        tx_index INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pq_registry_tx_addr_height
        ON pq_registry_tx (address, block_height DESC, tx_index DESC);
      CREATE INDEX IF NOT EXISTS idx_pq_registry_tx_height
        ON pq_registry_tx (block_height);
      CREATE INDEX IF NOT EXISTS idx_pq_registry_tx_pk_hash
        ON pq_registry_tx (pk_hash);

      CREATE TABLE IF NOT EXISTS pq_registry_proof (
        pk_hash TEXT PRIMARY KEY,
        address TEXT NOT NULL,
        alg TEXT NOT NULL,
        pk_b64 TEXT NOT NULL,
        pop_sig_b64 TEXT NOT NULL,
        pop_timestamp INTEGER NOT NULL,
        txid TEXT,
        verified INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pq_registry_proof_address
        ON pq_registry_proof (address, updated_at DESC);

      CREATE TABLE IF NOT EXISTS pq_scanner_blocks (
        block_height INTEGER PRIMARY KEY,
        block_hash TEXT NOT NULL,
        prev_block_hash TEXT NOT NULL,
        block_time INTEGER NOT NULL,
        scanned_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pq_network_stats_snapshot (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        circulating_doge TEXT NOT NULL,
        top5_exposed_doge TEXT NOT NULL,
        top5_exposed_pct REAL NOT NULL,
        top100_exposed_doge TEXT NOT NULL,
        top100_exposed_pct REAL NOT NULL,
        full_chain_exposed_pct REAL,
        top5_sample_size INTEGER NOT NULL DEFAULT 5,
        top100_sample_size INTEGER NOT NULL DEFAULT 100,
        scope_note TEXT NOT NULL,
        tip_height INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pq_address_balance_cache (
        address TEXT PRIMARY KEY,
        doge_balance_koinu TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  saveScannedBlock(
    block: Omit<ScannerBlockRow, 'scanned_at'>,
    txs: Array<Omit<RegistryTxRow, 'created_at'>>,
    nowSec: number = Math.floor(Date.now() / 1000)
  ): void {
    this.runInTransaction(() => {
      const upsertBlock = this.db.prepare(`
        INSERT INTO pq_scanner_blocks (block_height, block_hash, prev_block_hash, block_time, scanned_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(block_height) DO UPDATE SET
          block_hash = excluded.block_hash,
          prev_block_hash = excluded.prev_block_hash,
          block_time = excluded.block_time,
          scanned_at = excluded.scanned_at
      `);
      upsertBlock.run(block.block_height, block.block_hash, block.prev_block_hash, block.block_time, nowSec);

      const upsertTx = this.db.prepare(`
        INSERT INTO pq_registry_tx (
          txid, address, alg, alg_code, pk_hash, block_height, block_hash, block_time, op_return_hex, tx_index, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(txid) DO UPDATE SET
          address = excluded.address,
          alg = excluded.alg,
          alg_code = excluded.alg_code,
          pk_hash = excluded.pk_hash,
          block_height = excluded.block_height,
          block_hash = excluded.block_hash,
          block_time = excluded.block_time,
          op_return_hex = excluded.op_return_hex,
          tx_index = excluded.tx_index
      `);

      for (const tx of txs) {
        upsertTx.run(
          tx.txid,
          tx.address,
          tx.alg,
          tx.alg_code,
          tx.pk_hash,
          tx.block_height,
          tx.block_hash,
          tx.block_time,
          tx.op_return_hex,
          tx.tx_index,
          nowSec
        );
      }
    });
  }

  rollbackAboveHeight(forkHeight: number): { deletedBlocks: number; deletedTxs: number } {
    return this.runInTransaction(() => {
      const delTxs = this.db.prepare('DELETE FROM pq_registry_tx WHERE block_height > ?').run(forkHeight);
      const delBlocks = this.db.prepare('DELETE FROM pq_scanner_blocks WHERE block_height > ?').run(forkHeight);
      return {
        deletedBlocks: Number(delBlocks.changes),
        deletedTxs: Number(delTxs.changes),
      };
    });
  }

  getTipBlock(): ScannerBlockRow | null {
    const row = this.db
      .prepare('SELECT * FROM pq_scanner_blocks ORDER BY block_height DESC LIMIT 1')
      .get() as ScannerBlockRow | undefined;
    return row ?? null;
  }

  getBlockByHeight(height: number): ScannerBlockRow | null {
    const row = this.db
      .prepare('SELECT * FROM pq_scanner_blocks WHERE block_height = ?')
      .get(height) as ScannerBlockRow | undefined;
    return row ?? null;
  }

  upsertProof(
    proof: Omit<RegistryProofRow, 'created_at' | 'updated_at'>,
    nowSec: number = Math.floor(Date.now() / 1000)
  ): void {
    this.db
      .prepare(`
        INSERT INTO pq_registry_proof (
          pk_hash, address, alg, pk_b64, pop_sig_b64, pop_timestamp, txid, verified, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pk_hash) DO UPDATE SET
          address = excluded.address,
          alg = excluded.alg,
          pk_b64 = excluded.pk_b64,
          pop_sig_b64 = excluded.pop_sig_b64,
          pop_timestamp = excluded.pop_timestamp,
          txid = COALESCE(excluded.txid, pq_registry_proof.txid),
          verified = excluded.verified,
          updated_at = excluded.updated_at
      `)
      .run(
        proof.pk_hash,
        proof.address,
        proof.alg,
        proof.pk_b64,
        proof.pop_sig_b64,
        proof.pop_timestamp,
        proof.txid,
        proof.verified,
        nowSec,
        nowSec
      );
  }

  getProofByPkHash(pkHash: string): RegistryProofRow | null {
    const row = this.db
      .prepare('SELECT * FROM pq_registry_proof WHERE pk_hash = ?')
      .get(pkHash) as RegistryProofRow | undefined;
    return row ?? null;
  }

  getProofForAddressAndPkHash(address: string, pkHash: string): RegistryProofRow | null {
    const row = this.db
      .prepare('SELECT * FROM pq_registry_proof WHERE pk_hash = ? AND address = ? AND verified = 1')
      .get(pkHash, address) as RegistryProofRow | undefined;
    return row ?? null;
  }

  getLatestProofForAddress(address: string): RegistryProofRow | null {
    const row = this.db
      .prepare('SELECT * FROM pq_registry_proof WHERE address = ? AND verified = 1 ORDER BY updated_at DESC LIMIT 1')
      .get(address) as RegistryProofRow | undefined;
    return row ?? null;
  }

  getAddressTxHistory(address: string): RegistryTxRow[] {
    return this.db
      .prepare('SELECT * FROM pq_registry_tx WHERE address = ? ORDER BY block_height ASC, tx_index ASC')
      .all(address) as unknown as RegistryTxRow[];
  }

  getAddressRegistrySummary(address: string, currentTipHeight: number): AddressRegistrySummary {
    const latest = this.db
      .prepare(`
        SELECT * FROM pq_registry_tx
        WHERE address = ?
        ORDER BY block_height DESC, tx_index DESC
        LIMIT 1
      `)
      .get(address) as RegistryTxRow | undefined;

    if (latest) {
      const agg = this.db
        .prepare(`
          SELECT MIN(block_height) AS first_height, COUNT(*) AS cnt
          FROM pq_registry_tx
          WHERE address = ?
        `)
        .get(address) as { first_height: number; cnt: number };

      const proof = this.getProofForAddressAndPkHash(address, latest.pk_hash);
      const effectiveTip = Math.max(currentTipHeight, latest.block_height);
      const confirmations = effectiveTip - latest.block_height + 1;

      return {
        registered: true,
        status: 'confirmed',
        pk_hash: latest.pk_hash,
        alg: latest.alg,
        txid: latest.txid,
        block_height: latest.block_height,
        block_hash: latest.block_hash,
        block_time: latest.block_time,
        confirmations,
        first_registered_height: agg.first_height,
        registration_count: Number(agg.cnt),
        has_pop_proof: proof !== null,
        op_return_hex: latest.op_return_hex,
      };
    }

    const pendingProof = this.getLatestProofForAddress(address);
    if (pendingProof) {
      return {
        registered: false,
        status: 'proof_submitted',
        pk_hash: pendingProof.pk_hash,
        alg: pendingProof.alg,
        txid: pendingProof.txid,
        block_height: null,
        block_hash: null,
        block_time: null,
        confirmations: 0,
        first_registered_height: null,
        registration_count: 0,
        has_pop_proof: true,
        op_return_hex: null,
      };
    }

    return {
      registered: false,
      status: 'unregistered',
      pk_hash: null,
      alg: null,
      txid: null,
      block_height: null,
      block_hash: null,
      block_time: null,
      confirmations: 0,
      first_registered_height: null,
      registration_count: 0,
      has_pop_proof: false,
      op_return_hex: null,
    };
  }

  getRegistryRecordForCert(
    address: string,
    txid?: string
  ): { tx: RegistryTxRow; proof: RegistryProofRow | null; firstRegisteredHeight: number } | null {
    const tx = txid
      ? (this.db
          .prepare('SELECT * FROM pq_registry_tx WHERE address = ? AND txid = ? LIMIT 1')
          .get(address, txid) as RegistryTxRow | undefined)
      : (this.db
          .prepare('SELECT * FROM pq_registry_tx WHERE address = ? ORDER BY block_height DESC, tx_index DESC LIMIT 1')
          .get(address) as RegistryTxRow | undefined);

    if (!tx) return null;

    const firstRow = this.db
      .prepare('SELECT MIN(block_height) AS first_height FROM pq_registry_tx WHERE address = ?')
      .get(address) as { first_height: number };

    const proof = this.getProofForAddressAndPkHash(tx.address, tx.pk_hash);
    return {
      tx,
      proof,
      firstRegisteredHeight: firstRow.first_height,
    };
  }

  listLatestRegistryRecords(offset: number, limit: number): { items: RegistryListRow[]; total: number } {
    const totalRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM pq_registry_tx')
      .get() as { cnt: number };

    const rows = this.db
      .prepare(`
        SELECT
          t.address,
          t.alg,
          t.pk_hash,
          t.txid,
          t.block_height,
          t.block_hash,
          t.block_time,
          (SELECT MIN(t2.block_height) FROM pq_registry_tx t2 WHERE t2.address = t.address) AS first_registered_height,
          COALESCE(b.doge_balance_koinu, '0') AS doge_balance_koinu,
          CASE WHEN p.pk_hash IS NOT NULL AND p.verified = 1 THEN 1 ELSE 0 END AS verified_pop
        FROM pq_registry_tx t
        LEFT JOIN pq_registry_proof p
          ON p.pk_hash = t.pk_hash AND p.address = t.address
        LEFT JOIN pq_address_balance_cache b
          ON b.address = t.address
        ORDER BY t.block_height DESC, t.tx_index DESC
        LIMIT ? OFFSET ?
      `)
      .all(limit, offset) as Array<{
      address: string;
      alg: string;
      pk_hash: string;
      txid: string;
      block_height: number;
      block_hash: string;
      block_time: number;
      first_registered_height: number;
      doge_balance_koinu: string;
      verified_pop: number;
    }>;

    return {
      total: Number(totalRow.cnt),
      items: rows.map((r) => ({
        address: r.address,
        alg: r.alg,
        pk_hash: r.pk_hash,
        txid: r.txid,
        block_height: r.block_height,
        block_hash: r.block_hash,
        block_time: r.block_time,
        first_registered_height: r.first_registered_height,
        doge_balance_koinu: r.doge_balance_koinu,
        verified_pop: r.verified_pop === 1,
      })),
    };
  }

  getDistinctRegisteredAddresses(): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT address FROM pq_registry_tx ORDER BY address ASC')
      .all() as Array<{ address: string }>;
    return rows.map((r) => r.address);
  }

  countDistinctRegisteredAddresses(): number {
    const row = this.db
      .prepare('SELECT COUNT(DISTINCT address) AS cnt FROM pq_registry_tx')
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  upsertAddressBalance(
    address: string,
    dogeBalanceKoinu: string,
    nowSec: number = Math.floor(Date.now() / 1000)
  ): void {
    this.db
      .prepare(`
        INSERT INTO pq_address_balance_cache (address, doge_balance_koinu, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(address) DO UPDATE SET
          doge_balance_koinu = excluded.doge_balance_koinu,
          updated_at = excluded.updated_at
      `)
      .run(address, dogeBalanceKoinu, nowSec);
  }

  getTotalRegisteredDogeKoinu(): bigint {
    const rows = this.db
      .prepare(`
        SELECT DISTINCT t.address, COALESCE(b.doge_balance_koinu, '0') AS bal
        FROM pq_registry_tx t
        LEFT JOIN pq_address_balance_cache b ON b.address = t.address
      `)
      .all() as Array<{ address: string; bal: string }>;

    let sum = 0n;
    for (const row of rows) {
      try {
        sum += BigInt(row.bal);
      } catch {
        // ignore malformed cached value
      }
    }
    return sum;
  }

  saveStatsSnapshot(snapshot: NetworkStatsSnapshotRow): void {
    this.db
      .prepare(`
        INSERT INTO pq_network_stats_snapshot (
          id, circulating_doge, top5_exposed_doge, top5_exposed_pct,
          top100_exposed_doge, top100_exposed_pct, full_chain_exposed_pct,
          top5_sample_size, top100_sample_size, scope_note, tip_height, updated_at
        )
        VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          circulating_doge = excluded.circulating_doge,
          top5_exposed_doge = excluded.top5_exposed_doge,
          top5_exposed_pct = excluded.top5_exposed_pct,
          top100_exposed_doge = excluded.top100_exposed_doge,
          top100_exposed_pct = excluded.top100_exposed_pct,
          full_chain_exposed_pct = excluded.full_chain_exposed_pct,
          top5_sample_size = excluded.top5_sample_size,
          top100_sample_size = excluded.top100_sample_size,
          scope_note = excluded.scope_note,
          tip_height = excluded.tip_height,
          updated_at = excluded.updated_at
      `)
      .run(
        snapshot.circulating_doge,
        snapshot.top5_exposed_doge,
        snapshot.top5_exposed_pct,
        snapshot.top100_exposed_doge,
        snapshot.top100_exposed_pct,
        snapshot.full_chain_exposed_pct,
        snapshot.top5_sample_size,
        snapshot.top100_sample_size,
        snapshot.scope_note,
        snapshot.tip_height,
        snapshot.updated_at
      );
  }

  getStatsSnapshot(): NetworkStatsSnapshotRow | null {
    const row = this.db
      .prepare(`
        SELECT
          circulating_doge, top5_exposed_doge, top5_exposed_pct,
          top100_exposed_doge, top100_exposed_pct, full_chain_exposed_pct,
          top5_sample_size, top100_sample_size, scope_note, tip_height, updated_at
        FROM pq_network_stats_snapshot
        WHERE id = 1
      `)
      .get() as NetworkStatsSnapshotRow | undefined;
    return row ?? null;
  }
}
