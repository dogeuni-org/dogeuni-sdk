import { formatKoinuToDoge } from './address.js';
import { NetworkStatsSnapshotRow, PqDatabase } from './db.js';
import { DogeRpcProvider, RichListEntry, UtxoAuditProvider } from './providers.js';

export interface NetworkStatsResponseData {
  circulating_doge: string;
  top5_exposed_doge: string;
  top5_exposed_pct: number;
  top100_exposed_doge: string;
  top100_exposed_pct: number;
  full_chain_exposed_pct: number | null;
  top5_sample_size: number;
  top100_sample_size: number;
  scope_note: string;
  registered_addresses: number;
  registered_doge_total: string;
  registered_doge_koinu_total: string;
  tip_height: number;
  updated_at: number;
}

export interface NetworkStatsOptions {
  refreshIntervalMs?: number; // default: 1 hour (3_600_000 ms)
  defaultCirculatingDoge?: string;
  staticRichList?: RichListEntry[];
  nowSec?: () => number;
}

function roundPct(exposedKoinu: bigint, circulatingDoge: string): number {
  const circulatingNum = Number(circulatingDoge);
  if (!Number.isFinite(circulatingNum) || circulatingNum <= 0) return 0;
  const exposedDogeNum = Number(exposedKoinu) / 1e8;
  return Number(((exposedDogeNum / circulatingNum) * 100).toFixed(2));
}

export class PqNetworkStatsService {
  private readonly db: PqDatabase;
  private readonly utxoProvider: UtxoAuditProvider;
  private readonly rpc?: DogeRpcProvider;
  private readonly refreshIntervalMs: number;
  private readonly defaultCirculatingDoge: string;
  private readonly staticRichList?: RichListEntry[];
  private readonly nowSec: () => number;
  private timer: NodeJS.Timeout | null = null;
  private refreshing = false;

  constructor(
    db: PqDatabase,
    utxoProvider: UtxoAuditProvider,
    rpc?: DogeRpcProvider,
    options?: NetworkStatsOptions
  ) {
    this.db = db;
    this.utxoProvider = utxoProvider;
    this.rpc = rpc;
    this.refreshIntervalMs = options?.refreshIntervalMs ?? 3_600_000; // 1 hour
    this.defaultCirculatingDoge = options?.defaultCirculatingDoge ?? '156800000000';
    this.staticRichList = options?.staticRichList;
    this.nowSec = options?.nowSec ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * Scans Top 5 / Top 100 rich list addresses + registered address balances and persists snapshot.
   * Strictly labels Top 5 / Top 100 scope and keeps full_chain_exposed_pct = null until a full UTXO scan exists.
   */
  async refreshNow(): Promise<NetworkStatsSnapshotRow> {
    if (this.refreshing) {
      const existing = this.db.getStatsSnapshot();
      if (existing) return existing;
    }

    this.refreshing = true;
    try {
      const now = this.nowSec();
      const circulatingDoge =
        (this.utxoProvider.getCirculatingDoge ? await this.utxoProvider.getCirculatingDoge() : null) ??
        this.defaultCirculatingDoge;

      let richList: RichListEntry[] = [];
      if (this.utxoProvider.getTopRichList) {
        richList = await this.utxoProvider.getTopRichList(100);
      }
      if (richList.length === 0 && this.staticRichList) {
        richList = this.staticRichList.slice(0, 100);
      }

      // Sort descending by balance to ensure Top 5 and Top 100 ordering
      const sortedTop100 = [...richList]
        .sort((a, b) => {
          const diff = BigInt(b.balanceKoinu || '0') - BigInt(a.balanceKoinu || '0');
          return diff > 0n ? 1 : diff < 0n ? -1 : 0;
        })
        .slice(0, 100);

      let top5ExposedKoinu = 0n;
      let top100ExposedKoinu = 0n;

      for (let i = 0; i < sortedTop100.length; i++) {
        const entry = sortedTop100[i];
        try {
          const summary = await this.utxoProvider.getAddressSummary(entry.address);
          const balKoinu = BigInt(summary.balanceKoinu || entry.balanceKoinu || '0');
          if (summary.spendCount > 0) {
            top100ExposedKoinu += balKoinu;
            if (i < 5) {
              top5ExposedKoinu += balKoinu;
            }
          }
        } catch {
          // Skip transient per-address error without aborting the entire hourly snapshot
        }
      }

      // Refresh balances for all distinct registered addresses
      const registeredAddrs = this.db.getDistinctRegisteredAddresses();
      for (const addr of registeredAddrs) {
        try {
          const summary = await this.utxoProvider.getAddressSummary(addr);
          this.db.upsertAddressBalance(addr, summary.balanceKoinu || '0', now);
        } catch {
          // Preserve previous cached balance if upstream temporarily fails
        }
      }

      let tipHeight = this.db.getTipBlock()?.block_height ?? 0;
      if (this.rpc) {
        try {
          tipHeight = await this.rpc.getBlockCount();
        } catch {
          // Fallback to scanner tip height
        }
      }

      const top5Count = Math.min(5, sortedTop100.length);
      const top100Count = sortedTop100.length;

      const snapshot: NetworkStatsSnapshotRow = {
        circulating_doge: circulatingDoge,
        top5_exposed_doge: formatKoinuToDoge(top5ExposedKoinu),
        top5_exposed_pct: roundPct(top5ExposedKoinu, circulatingDoge),
        top100_exposed_doge: formatKoinuToDoge(top100ExposedKoinu),
        top100_exposed_pct: roundPct(top100ExposedKoinu, circulatingDoge),
        full_chain_exposed_pct: null, // Strictly null until full UTXO set snapshot scan completes
        top5_sample_size: top5Count,
        top100_sample_size: top100Count,
        scope_note: `Sampled Top ${top5Count} / Top ${top100Count} rich-list addresses only (lower bound; NOT full-chain total; full_chain_exposed_pct remains null until full UTXO snapshot scan completes).`,
        tip_height: tipHeight,
        updated_at: now,
      };

      this.db.saveStatsSnapshot(snapshot);
      return snapshot;
    } finally {
      this.refreshing = false;
    }
  }

  getStats(): NetworkStatsResponseData {
    const snapshot = this.db.getStatsSnapshot();
    const registeredAddresses = this.db.countDistinctRegisteredAddresses();
    const registeredDogeKoinu = this.db.getTotalRegisteredDogeKoinu();
    const scannerTip = this.db.getTipBlock()?.block_height ?? 0;

    if (!snapshot) {
      return {
        circulating_doge: this.defaultCirculatingDoge,
        top5_exposed_doge: '0',
        top5_exposed_pct: 0,
        top100_exposed_doge: '0',
        top100_exposed_pct: 0,
        full_chain_exposed_pct: null,
        top5_sample_size: 0,
        top100_sample_size: 0,
        scope_note:
          'Top 5 / Top 100 rich-list snapshot not yet populated (lower bound; full_chain_exposed_pct remains null until full UTXO snapshot scan completes).',
        registered_addresses: registeredAddresses,
        registered_doge_total: formatKoinuToDoge(registeredDogeKoinu),
        registered_doge_koinu_total: registeredDogeKoinu.toString(),
        tip_height: scannerTip,
        updated_at: 0,
      };
    }

    return {
      ...snapshot,
      registered_addresses: registeredAddresses,
      registered_doge_total: formatKoinuToDoge(registeredDogeKoinu),
      registered_doge_koinu_total: registeredDogeKoinu.toString(),
      tip_height: Math.max(snapshot.tip_height, scannerTip),
    };
  }

  startHourlyScheduler(onError?: (err: unknown) => void): void {
    if (this.timer) return;
    const run = async () => {
      try {
        await this.refreshNow();
      } catch (err) {
        if (onError) onError(err);
      }
    };
    void run();
    this.timer = setInterval(() => {
      void run();
    }, this.refreshIntervalMs);
    this.timer.unref?.();
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
