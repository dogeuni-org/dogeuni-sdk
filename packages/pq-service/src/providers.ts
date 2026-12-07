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

function isNotFoundErrorMessage(msg?: string): boolean {
  if (!msg) return false;
  return /not found/i.test(msg);
}

function dogeDecimalToKoinuString(value: number | string | undefined): string {
  if (value === undefined || value === null) return '0';
  let str = typeof value === 'number' ? value.toFixed(8) : String(value).trim();
  if (!str) return '0';
  if (/^[+-]?\d+(\.\d+)?[eE][+-]?\d+$/.test(str)) {
    const num = Number(str);
    if (!Number.isFinite(num) || num <= 0) return '0';
    str = num.toFixed(8);
  }
  if (str.startsWith('-')) return '0';
  if (str.startsWith('+')) str = str.slice(1);
  const parts = str.split('.');
  const whole = (parts[0] ?? '0').replace(/^0+(?=\d)/, '') || '0';
  const frac = (parts[1] ?? '').padEnd(8, '0').slice(0, 8);
  if (!/^\d+$/.test(whole) || !/^\d{8}$/.test(frac)) return '0';
  return (BigInt(whole) * 100_000_000n + BigInt(frac)).toString();
}

function parseKoinuUnits(units?: string | number, fallbackDoge?: number | string): string {
  if (units !== undefined && units !== null) {
    const cleaned = String(units).trim();
    if (/^\d+$/.test(cleaned)) {
      return BigInt(cleaned).toString();
    }
  }
  return dogeDecimalToKoinuString(fallbackDoge);
}

interface UtxoBalanceResponse {
  balance?: number | string;
  balance_units?: string;
  error?: string;
}

interface UtxoListResponse {
  utxo?: Array<unknown> | null;
  error?: string;
}

interface UtxoTxVin {
  address?: string;
  addresses?: string[];
}

interface UtxoTxItem {
  txid: string;
  height?: number;
  time?: number;
  vins?: UtxoTxVin[];
}

interface UtxoTxByAddressResponse {
  state?: number;
  tx?: UtxoTxItem[] | null;
  error?: string;
}

/**
 * HTTP client for the production utxo.dogeuni.com Dogecoin address indexer
 * (form-POST endpoints: /getBalance, /utxo, /getTxByAddress).
 */
export class HttpUtxoIndexClient implements UtxoAuditProvider {
  private readonly baseUrl: string;
  private readonly richListUrl?: string;
  private readonly circulatingDoge: string;
  private readonly timeoutMs: number;
  private readonly pageSize: number;
  private readonly maxHistoryPages: number;

  constructor(options: {
    baseUrl: string;
    richListUrl?: string;
    circulatingDoge?: string;
    timeoutMs?: number;
    pageSize?: number;
    maxHistoryPages?: number;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.richListUrl = options.richListUrl;
    this.circulatingDoge = options.circulatingDoge ?? '156800000000';
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.pageSize = Math.max(1, options.pageSize ?? 50);
    this.maxHistoryPages = Math.max(1, options.maxHistoryPages ?? 5);
  }

  private async postForm<T>(endpoint: string, params: Record<string, string>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const body = new URLSearchParams(params).toString();
      const res = await fetch(`${this.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body,
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new IndexerUnavailableError(`UTXO indexer HTTP ${res.status} on ${endpoint}`);
      }
      return (await res.json()) as T;
    } catch (err) {
      if (err instanceof IndexerUnavailableError) throw err;
      throw new IndexerUnavailableError(
        `UTXO indexer request failed on ${endpoint}: ${(err as Error).message}`
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchBalanceKoinu(address: string): Promise<string> {
    const data = await this.postForm<UtxoBalanceResponse>('/getBalance', { address });
    if (data.error) {
      if (isNotFoundErrorMessage(data.error)) {
        return '0';
      }
      throw new IndexerUnavailableError(`UTXO indexer /getBalance error: ${data.error}`);
    }
    return parseKoinuUnits(data.balance_units, data.balance);
  }

  private async fetchUtxoCount(address: string): Promise<number> {
    const data = await this.postForm<UtxoListResponse>('/utxo', {
      address,
      amount: '10000000000000',
      count: '10000000000',
      small_change: '0',
    });
    if (data.error) {
      if (isNotFoundErrorMessage(data.error)) {
        return 0;
      }
      throw new IndexerUnavailableError(`UTXO indexer /utxo error: ${data.error}`);
    }
    return Array.isArray(data.utxo) ? data.utxo.length : 0;
  }

  private async fetchSpendHistory(
    address: string
  ): Promise<{ spendCount: number; firstSpend: FirstSpendInfo | null }> {
    const spendsByTxid = new Map<string, FirstSpendInfo>();

    for (let page = 0; page < this.maxHistoryPages; page++) {
      let data: UtxoTxByAddressResponse;
      try {
        data = await this.postForm<UtxoTxByAddressResponse>('/getTxByAddress', {
          address,
          limit: String(this.pageSize),
          offset: String(page * this.pageSize),
        });
      } catch (err) {
        if (page > 0 && spendsByTxid.size > 0) {
          break;
        }
        throw err;
      }

      if (data.error) {
        if (isNotFoundErrorMessage(data.error)) {
          break;
        }
        if (page > 0 && spendsByTxid.size > 0) {
          break;
        }
        throw new IndexerUnavailableError(`UTXO indexer /getTxByAddress error: ${data.error}`);
      }

      if (data.state === 1) {
        throw new IndexerUnavailableError(
          'UTXO indexer is still building address history (state=1)'
        );
      }

      const txs = Array.isArray(data.tx) ? data.tx : [];
      for (const tx of txs) {
        const spentByAddr = (tx.vins ?? []).some(
          (v) => v.address === address || (v.addresses ?? []).includes(address)
        );
        if (spentByAddr && tx.txid && !spendsByTxid.has(tx.txid)) {
          spendsByTxid.set(tx.txid, {
            txid: tx.txid,
            height: tx.height ?? 0,
            time: tx.time ?? 0,
          });
        }
      }

      if (txs.length < this.pageSize) {
        break;
      }
    }

    const spends = Array.from(spendsByTxid.values());
    // Sort ascending by block height/time to identify the earliest observed public-key exposure
    spends.sort((a, b) => (a.height !== b.height ? a.height - b.height : a.time - b.time));

    return {
      spendCount: spends.length,
      firstSpend: spends.length > 0 ? spends[0] : null,
    };
  }

  async getAddressSummary(address: string): Promise<AddressChainSummary> {
    const [balanceKoinu, history] = await Promise.all([
      this.fetchBalanceKoinu(address),
      this.fetchSpendHistory(address),
    ]);

    const utxoCount = BigInt(balanceKoinu) > 0n ? await this.fetchUtxoCount(address) : 0;

    return {
      address,
      balanceKoinu,
      utxoCount,
      spendCount: history.spendCount,
      firstSpend: history.firstSpend,
    };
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
 * HTTP client for Cardinals / DRC-20 holdings lookup (dogeuni-node POST /v3/drc20/address).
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
      const res = await fetch(`${this.baseUrl}/v3/drc20/address`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ receive_address: address, limit: 100, offset: 0 }),
        signal: controller.signal,
      });
      if (!res.ok) {
        return { total: 0, items: [] };
      }
      const json = (await res.json()) as {
        code?: number;
        data?: Array<{
          tick?: string;
          amt?: string | number;
          amt_sum?: string | number;
          balance?: string | number;
        }> | null;
        total?: number;
      };
      if (json.code !== undefined && json.code !== 200) {
        return { total: 0, items: [] };
      }
      const items: CardinalsTokenBalance[] = (json.data ?? [])
        .map((item) => {
          const rawBalance = item.amt ?? item.amt_sum ?? item.balance ?? '0';
          return {
            tick: item.tick ?? '',
            balance: String(rawBalance).trim(),
          };
        })
        .filter((item) => item.tick.length > 0 && item.balance.length > 0 && !/^0+(\.0+)?$/.test(item.balance));
      return {
        total: typeof json.total === 'number' && json.total >= items.length ? json.total : items.length,
        items,
      };
    } catch {
      return { total: 0, items: [] };
    } finally {
      clearTimeout(timer);
    }
  }
}
