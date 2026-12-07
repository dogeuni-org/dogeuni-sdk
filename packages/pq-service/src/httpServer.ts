import http from 'node:http';
import { validateDogeMainnetAddress } from './address.js';
import { InvalidAddressError, PqAuditService } from './auditService.js';
import { PopProofSubmission, verifyPopSubmission } from './crypto.js';
import { PqDatabase } from './db.js';
import { IndexerUnavailableError } from './providers.js';
import { SlidingWindowRateLimiter } from './rateLimiter.js';
import { PqNetworkStatsService } from './statsService.js';

export interface PqCertificateFull {
  schema: 'dogeuni-pq-cert-v1';
  network: 'dogecoin-mainnet';
  address: string;
  alg: string;
  pk_b64: string;
  pk_hash: string;
  pop_timestamp: number;
  pop_sig_b64: string;
  txid: string;
  block_height: number;
  block_hash: string;
  block_time: number;
  op_return_hex: string;
  first_registered_height: number;
  cert_level: 'full_with_pop';
}

export interface PqCertificateOnchainOnly {
  schema: 'dogeuni-pq-cert-v1';
  network: 'dogecoin-mainnet';
  address: string;
  alg: string;
  pk_hash: string;
  txid: string;
  block_height: number;
  block_hash: string;
  block_time: number;
  op_return_hex: string;
  first_registered_height: number;
  cert_level: 'onchain_only';
}

export type PqCertificate = PqCertificateFull | PqCertificateOnchainOnly;

export interface PqHttpServerDependencies {
  db: PqDatabase;
  auditService: PqAuditService;
  statsService: PqNetworkStatsService;
  proofRateLimiter?: SlidingWindowRateLimiter;
  nowSec?: () => number;
  trustProxy?: boolean;
  corsOrigin?: string;
}

const MAX_BODY_BYTES = 64 * 1024; // 64 KB limit for POST /v1/pq/proof

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  const payload = JSON.stringify(body);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload).toString(),
    ...extraHeaders,
  };
  res.writeHead(statusCode, headers);
  res.end(payload);
}

function sendSuccess(
  res: http.ServerResponse,
  data: unknown,
  extraHeaders?: Record<string, string>
): void {
  sendJson(res, 200, { code: 200, msg: 'success', data }, extraHeaders);
}

function sendError(
  res: http.ServerResponse,
  statusCode: number,
  errorCode: string,
  message: string,
  extraHeaders?: Record<string, string>
): void {
  sendJson(
    res,
    statusCode,
    {
      code: statusCode,
      msg: message,
      error: {
        code: errorCode,
        message,
      },
    },
    extraHeaders
  );
}

function extractClientIp(req: http.IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim().length > 0) {
      return xff.split(',')[0].trim();
    }
    if (Array.isArray(xff) && xff.length > 0) {
      return xff[0].split(',')[0].trim();
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

export function createPqHttpHandler(deps: PqHttpServerDependencies): http.RequestListener {
  const proofLimiter =
    deps.proofRateLimiter ??
    new SlidingWindowRateLimiter({
      maxRequests: 20,
      windowMs: 60_000,
    });
  const nowSec = deps.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const trustProxy = deps.trustProxy ?? false;
  const corsOrigin = deps.corsOrigin ?? '*';

  const baseCorsHeaders: Record<string, string> = {
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };

  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, baseCorsHeaders);
      res.end();
      return;
    }

    const host = req.headers.host ?? 'localhost';
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${host}`);
    } catch {
      sendError(res, 400, 'invalid_request', 'Malformed URL', baseCorsHeaders);
      return;
    }

    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    try {
      // 1. GET /v1/pq/stats
      if (method === 'GET' && pathname === '/v1/pq/stats') {
        const stats = deps.statsService.getStats();
        sendSuccess(res, stats, {
          ...baseCorsHeaders,
          'Cache-Control': 'public, max-age=60',
        });
        return;
      }

      // 2. GET /v1/pq/audit?address=D...
      if (method === 'GET' && pathname === '/v1/pq/audit') {
        const address = url.searchParams.get('address') ?? '';
        try {
          const audit = await deps.auditService.auditAddress(address);
          sendSuccess(res, audit, baseCorsHeaders);
        } catch (err) {
          if (err instanceof InvalidAddressError) {
            sendError(res, 400, 'invalid_address', err.message, baseCorsHeaders);
            return;
          }
          if (err instanceof IndexerUnavailableError) {
            sendError(res, 503, 'indexer_syncing', err.message, baseCorsHeaders);
            return;
          }
          throw err;
        }
        return;
      }

      // 3. POST /v1/pq/proof (per-IP 20 req/min rate limit)
      if (method === 'POST' && pathname === '/v1/pq/proof') {
        const ip = extractClientIp(req, trustProxy);
        const rate = proofLimiter.check(ip);
        if (!rate.allowed) {
          sendError(
            res,
            429,
            'rate_limit_exceeded',
            'Rate limit exceeded (max 20 requests per minute per IP)',
            {
              ...baseCorsHeaders,
              'Retry-After': String(rate.retryAfterSec),
            }
          );
          return;
        }

        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendError(res, 400, 'invalid_proof', (err as Error).message, baseCorsHeaders);
          return;
        }

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendError(res, 400, 'invalid_proof', 'request body must be a JSON object', baseCorsHeaders);
          return;
        }

        const verified = verifyPopSubmission(body as Partial<PopProofSubmission>, {
          nowSec: nowSec(),
        });
        if (!verified.valid) {
          sendError(res, 400, verified.errorCode, verified.reason, baseCorsHeaders);
          return;
        }

        deps.db.upsertProof(
          {
            pk_hash: verified.pkHashHex,
            address: verified.address,
            alg: verified.alg,
            pk_b64: verified.pkB64,
            pop_sig_b64: verified.popSigB64,
            pop_timestamp: verified.popTimestamp,
            txid: verified.txid,
            verified: 1,
          },
          nowSec()
        );

        const tipHeight = deps.db.getTipBlock()?.block_height ?? 0;
        const registrySummary = deps.db.getAddressRegistrySummary(verified.address, tipHeight);

        sendSuccess(
          res,
          {
            verified: true,
            address: verified.address,
            alg: verified.alg,
            pk_hash: verified.pkHashHex,
            pop_timestamp: verified.popTimestamp,
            txid: verified.txid ?? registrySummary.txid,
            onchain_registered: registrySummary.registered && registrySummary.pk_hash === verified.pkHashHex,
            block_height:
              registrySummary.registered && registrySummary.pk_hash === verified.pkHashHex
                ? registrySummary.block_height
                : null,
          },
          baseCorsHeaders
        );
        return;
      }

      // 4. GET /v1/pq/registry/list?offset=0&limit=50
      if (method === 'GET' && pathname === '/v1/pq/registry/list') {
        const rawOffset = Number(url.searchParams.get('offset') ?? '0');
        const rawLimit = Number(url.searchParams.get('limit') ?? '50');
        const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
        const limit =
          Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(100, Math.floor(rawLimit)) : 50;

        const { items, total } = deps.db.listLatestRegistryRecords(offset, limit);
        sendSuccess(
          res,
          {
            total,
            offset,
            limit,
            items,
          },
          baseCorsHeaders
        );
        return;
      }

      // 5. GET /v1/pq/cert?address=D...&txid=...
      if (method === 'GET' && pathname === '/v1/pq/cert') {
        const address = url.searchParams.get('address') ?? '';
        const addrCheck = validateDogeMainnetAddress(address);
        if (!addrCheck.valid) {
          sendError(res, 400, 'invalid_address', addrCheck.reason, baseCorsHeaders);
          return;
        }

        const txidParam = url.searchParams.get('txid')?.trim().toLowerCase() || undefined;
        if (txidParam !== undefined && !/^[0-9a-f]{64}$/.test(txidParam)) {
          sendError(res, 404, 'not_found', 'Registry record not found for specified txid', baseCorsHeaders);
          return;
        }

        const record = deps.db.getRegistryRecordForCert(addrCheck.address, txidParam);
        if (!record) {
          sendError(res, 404, 'not_found', 'No confirmed DPQ1 registry record found for address', baseCorsHeaders);
          return;
        }

        const cert: PqCertificate = record.proof
          ? {
              schema: 'dogeuni-pq-cert-v1',
              network: 'dogecoin-mainnet',
              address: record.tx.address,
              alg: record.tx.alg,
              pk_b64: record.proof.pk_b64,
              pk_hash: record.tx.pk_hash,
              pop_timestamp: record.proof.pop_timestamp,
              pop_sig_b64: record.proof.pop_sig_b64,
              txid: record.tx.txid,
              block_height: record.tx.block_height,
              block_hash: record.tx.block_hash,
              block_time: record.tx.block_time,
              op_return_hex: record.tx.op_return_hex,
              first_registered_height: record.firstRegisteredHeight,
              cert_level: 'full_with_pop',
            }
          : {
              schema: 'dogeuni-pq-cert-v1',
              network: 'dogecoin-mainnet',
              address: record.tx.address,
              alg: record.tx.alg,
              pk_hash: record.tx.pk_hash,
              txid: record.tx.txid,
              block_height: record.tx.block_height,
              block_hash: record.tx.block_hash,
              block_time: record.tx.block_time,
              op_return_hex: record.tx.op_return_hex,
              first_registered_height: record.firstRegisteredHeight,
              cert_level: 'onchain_only',
            };

        const download = url.searchParams.get('download') === '1';
        const extraHeaders: Record<string, string> = { ...baseCorsHeaders };
        if (download) {
          extraHeaders['Content-Disposition'] = `attachment; filename="doge-pq-cert-${record.tx.address}.json"`;
        }
        sendSuccess(res, cert, extraHeaders);
        return;
      }

      // Health endpoint
      if (method === 'GET' && pathname === '/health') {
        const tip = deps.db.getTipBlock();
        sendSuccess(
          res,
          {
            status: 'ok',
            scanner_tip_height: tip?.block_height ?? null,
          },
          baseCorsHeaders
        );
        return;
      }

      sendError(res, 404, 'not_found', `Route not found: ${method} ${pathname}`, baseCorsHeaders);
    } catch (err) {
      if (err instanceof IndexerUnavailableError) {
        sendError(res, 503, 'indexer_syncing', err.message, baseCorsHeaders);
        return;
      }
      sendError(res, 500, 'internal_error', (err as Error).message || 'Internal server error', baseCorsHeaders);
    }
  };
}

export function createPqHttpServer(deps: PqHttpServerDependencies): http.Server {
  return http.createServer(createPqHttpHandler(deps));
}
