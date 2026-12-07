# @dogeuni-org/pq-service

DogeUni Dogecoin Post-Quantum Public-Key Exposure Audit & `pq-registry` (`DPQ1`) Backend Service.

## Overview

- **Zero consensus changes**: Uses independent SQLite tables (`pq_registry_tx`, `pq_registry_proof`, `pq_scanner_blocks`, `pq_network_stats_snapshot`, `pq_address_balance_cache`); never modifies Cardinals consensus tables.
- **Cryptography**: FIPS 204 **ML-DSA-65** (`@noble/post-quantum/ml-dsa`) + **HKDF-SHA256** (`@noble/hashes/hkdf`), verified byte-for-byte against Go 1.27.3 `crypto/mldsa` vectors (`pq_registry_vectors.json`).

## HTTP API (`{"code":200,"msg":"success","data":...}`)

| Endpoint | Method | Description |
|---|---|---|
| `/v1/pq/audit?address=D...` | `GET` | Validates Dogecoin mainnet address (`p2pkh` / `p2sh`), checks historical spends (`spend_count > 0`), DOGE balance/UTXOs, Cardinals DRC-20 holdings, and `pq-registry` status; returns 4-tier `risk_level` (`safe_unexposed`, `low_empty_exposed`, `medium_exposed`, `high_exposed`). |
| `/v1/pq/stats` | `GET` | Returns hourly Top 5 / Top 100 rich-list exposure totals/percentages (explicitly scoped, `full_chain_exposed_pct: null` until full UTXO scan) and `pq-registry` coverage (`Cache-Control: public, max-age=60`). |
| `/v1/pq/proof` | `POST` | Validates `SHA256(pk) == pk_hash`, timestamp skew `<= 15m`, and FIPS 204 ML-DSA-65 PoP signature (`context = "dogeuni-pq-registry-v1/pop"`). Rate limited to 20 requests/min per IP (`429 rate_limit_exceeded` + `Retry-After`). |
| `/v1/pq/registry/list?offset=0&limit=50` | `GET` | Paginated latest confirmed on-chain `DPQ1` registrations with `first_registered_height`, cached balance, and `verified_pop`. |
| `/v1/pq/cert?address=D...&txid=...` | `GET` | Exports offline-verifiable `dogeuni-pq-cert-v1` JSON certificate (full with PoP when proof exists, on-chain fields version otherwise; `?download=1` adds `Content-Disposition`). |

## Run & Test

```bash
cd packages/pq-service
npm install
npm run build
npm test
PORT=8090 PQ_DB_PATH=./pq-registry.sqlite UTXO_API_URL=https://utxo.dogeuni.com CARDINALS_API_URL=https://api.dogeuni.com npm start
```
