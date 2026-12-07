import { DogeAddressType, formatKoinuToDoge, validateDogeMainnetAddress } from './address.js';
import { AddressRegistrySummary, PqDatabase } from './db.js';
import {
  CardinalsHoldings,
  CardinalsProvider,
  FirstSpendInfo,
  UtxoAuditProvider,
} from './providers.js';

export type RiskLevel =
  | 'safe_unexposed'
  | 'low_empty_exposed'
  | 'medium_exposed'
  | 'high_exposed';

export interface AuditResponseData {
  address: string;
  addr_type: DogeAddressType;
  addr_type_note: string | null;
  exposed: boolean;
  risk_level: RiskLevel;
  spend_count: number;
  first_spend: FirstSpendInfo | null;
  doge_balance_koinu: string;
  doge_balance: string;
  utxo_count: number;
  cardinals_tokens: CardinalsHoldings;
  cardinals_reuse_warning: boolean;
  registry: AddressRegistrySummary;
  notary_boundary_notice: string;
}

export class InvalidAddressError extends Error {
  readonly code = 'invalid_address';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAddressError';
  }
}

export function classifyRiskLevel(params: {
  exposed: boolean;
  dogeBalanceKoinu: bigint;
  cardinalsTokenCount: number;
  registeredOnChain: boolean;
}): RiskLevel {
  if (!params.exposed) {
    return 'safe_unexposed';
  }
  const hasAssets = params.dogeBalanceKoinu > 0n || params.cardinalsTokenCount > 0;
  if (!hasAssets) {
    return 'low_empty_exposed';
  }
  if (params.registeredOnChain) {
    return 'medium_exposed';
  }
  return 'high_exposed';
}

export class PqAuditService {
  private readonly db: PqDatabase;
  private readonly utxoProvider: UtxoAuditProvider;
  private readonly cardinalsProvider: CardinalsProvider;
  private readonly nowSec: () => number;

  constructor(params: {
    db: PqDatabase;
    utxoProvider: UtxoAuditProvider;
    cardinalsProvider: CardinalsProvider;
    nowSec?: () => number;
  }) {
    this.db = params.db;
    this.utxoProvider = params.utxoProvider;
    this.cardinalsProvider = params.cardinalsProvider;
    this.nowSec = params.nowSec ?? (() => Math.floor(Date.now() / 1000));
  }

  async auditAddress(rawAddress: string): Promise<AuditResponseData> {
    const validation = validateDogeMainnetAddress(rawAddress);
    if (!validation.valid) {
      throw new InvalidAddressError(validation.reason);
    }

    const [chainSummary, cardinalsHoldings] = await Promise.all([
      this.utxoProvider.getAddressSummary(validation.address),
      this.cardinalsProvider.getAddressHoldings(validation.address),
    ]);

    const dogeBalanceKoinu = BigInt(chainSummary.balanceKoinu || '0');
    const exposed = chainSummary.spendCount > 0;
    const tipBlock = this.db.getTipBlock();
    const currentTipHeight = tipBlock ? tipBlock.block_height : 0;
    const registry = this.db.getAddressRegistrySummary(validation.address, currentTipHeight);

    // Refresh cached balance for registered addresses so /stats and /registry/list stay fresh
    if (registry.registered) {
      this.db.upsertAddressBalance(validation.address, dogeBalanceKoinu.toString(), this.nowSec());
    }

    const activeCardinalsItems = cardinalsHoldings.items.filter((t) => {
      try {
        return Number(t.balance) > 0;
      } catch {
        return t.balance !== '0' && t.balance !== '';
      }
    });
    const activeCardinalsCount =
      activeCardinalsItems.length > 0 ? activeCardinalsItems.length : cardinalsHoldings.total;

    const riskLevel = classifyRiskLevel({
      exposed,
      dogeBalanceKoinu,
      cardinalsTokenCount: activeCardinalsCount,
      registeredOnChain: registry.registered,
    });

    const firstSpend: FirstSpendInfo | null = exposed ? chainSummary.firstSpend : null;

    return {
      address: validation.address,
      addr_type: validation.addrType,
      addr_type_note:
        validation.addrType === 'p2sh'
          ? 'P2SH address reveals its redeemScript (and embedded public keys) on first spend; DPQ1 v1 on-chain registry currently supports single-address P2PKH (D...) addresses only.'
          : null,
      exposed,
      risk_level: riskLevel,
      spend_count: chainSummary.spendCount,
      first_spend: firstSpend,
      doge_balance_koinu: dogeBalanceKoinu.toString(),
      doge_balance: formatKoinuToDoge(dogeBalanceKoinu),
      utxo_count: chainSummary.utxoCount,
      cardinals_tokens: {
        total: activeCardinalsCount,
        items: activeCardinalsItems,
      },
      cardinals_reuse_warning: activeCardinalsCount > 0,
      registry,
      notary_boundary_notice:
        'pq-registry (notary edition) provides on-chain timestamped post-quantum ownership attestation; before a Dogecoin L1 PQ soft fork or Cardinals pq-v1 activation, on-chain spending remains controlled by secp256k1.',
    };
  }
}
