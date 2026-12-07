import crypto from 'node:crypto';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { validateDogeMainnetAddress } from './address.js';

export const PQ_HKDF_SALT = 'dogeuni-pq-v1';
export const PQ_HKDF_INFO_MLDSA65_0 = 'mldsa65/0';
export const PQ_POP_CONTEXT = 'dogeuni-pq-registry-v1/pop';
export const PQ_POP_DOMAIN_PREFIX = 'DPQ1-POP\x00';
export const MLDSA65_PK_BYTES = 1952;
export const MLDSA65_SIG_BYTES = 3309;
export const POP_MAX_TIMESTAMP_SKEW_SEC = 15 * 60; // 15 minutes

export interface DerivedPqKeyPair {
  pqSeed: Uint8Array;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  pkB64: string;
  pkHashHex: string;
}

export interface PopProofSubmission {
  address: string;
  alg: string;
  pk_b64: string;
  pk_hash: string;
  pop_timestamp: number;
  pop_sig_b64: string;
  txid?: string;
}

export type PopVerificationResult =
  | {
      valid: true;
      address: string;
      alg: 'mldsa65';
      pkHashHex: string;
      pkB64: string;
      popSigB64: string;
      popTimestamp: number;
      txid: string | null;
      messageHex: string;
    }
  | {
      valid: false;
      errorCode: 'invalid_address' | 'invalid_proof';
      reason: string;
    };

export function sha256Bytes(data: Uint8Array): Buffer {
  return crypto.createHash('sha256').update(data).digest();
}

export function sha256Hex(data: Uint8Array): string {
  return sha256Bytes(data).toString('hex');
}

/**
 * Strict Base64 decoder: rejects invalid characters, whitespace, or non-canonical padding.
 */
export function decodeStrictBase64(input: string): Buffer | null {
  if (typeof input !== 'string' || input.length === 0 || input.length % 4 !== 0) {
    return null;
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(input)) {
    return null;
  }
  const buf = Buffer.from(input, 'base64');
  if (buf.toString('base64') !== input) {
    return null;
  }
  return buf;
}

/**
 * Derives ML-DSA-65 keypair deterministically from a 64-byte BIP39 seed per §2.1.
 */
export function deriveMlDsa65FromBip39Seed(
  bip39Seed: Uint8Array,
  options?: { salt?: string; info?: string }
): DerivedPqKeyPair {
  const salt = Buffer.from(options?.salt ?? PQ_HKDF_SALT, 'utf8');
  const info = Buffer.from(options?.info ?? PQ_HKDF_INFO_MLDSA65_0, 'utf8');
  const pqSeed = hkdf(nobleSha256, bip39Seed, salt, info, 32);
  const { publicKey, secretKey } = ml_dsa65.keygen(pqSeed);
  return {
    pqSeed,
    publicKey,
    secretKey,
    pkB64: Buffer.from(publicKey).toString('base64'),
    pkHashHex: sha256Hex(publicKey),
  };
}

/**
 * Computes the §2.3 PoP preimage and 32-byte SHA-256 message digest:
 *   preimage = "DPQ1-POP\x00" || address || pk_hash_hex || decimal(timestamp_unix_sec)
 *   message  = SHA-256(preimage)
 */
export function buildPopMessage(
  address: string,
  pkHashHex: string,
  timestampUnixSec: number
): { preimage: Buffer; message: Buffer } {
  const preimage = Buffer.concat([
    Buffer.from(PQ_POP_DOMAIN_PREFIX, 'utf8'),
    Buffer.from(address, 'utf8'),
    Buffer.from(pkHashHex, 'utf8'),
    Buffer.from(String(timestampUnixSec), 'utf8'),
  ]);
  const message = sha256Bytes(preimage);
  return { preimage, message };
}

/**
 * Signs a §2.3 ML-DSA-65 Proof-of-Possession using FIPS 204 context "dogeuni-pq-registry-v1/pop".
 */
export function signPopProof(
  secretKey: Uint8Array,
  address: string,
  pkHashHex: string,
  timestampUnixSec: number
): Uint8Array {
  const { message } = buildPopMessage(address, pkHashHex.toLowerCase(), timestampUnixSec);
  const context = Buffer.from(PQ_POP_CONTEXT, 'utf8');
  return ml_dsa65.sign(message, secretKey, { context });
}

/**
 * Verifies a FIPS 204 ML-DSA-65 PoP signature directly on raw bytes.
 */
export function verifyMlDsa65PopSignature(params: {
  publicKey: Uint8Array;
  signature: Uint8Array;
  address: string;
  pkHashHex: string;
  timestampUnixSec: number;
}): boolean {
  if (params.publicKey.length !== MLDSA65_PK_BYTES || params.signature.length !== MLDSA65_SIG_BYTES) {
    return false;
  }
  const { message } = buildPopMessage(params.address, params.pkHashHex, params.timestampUnixSec);
  const context = Buffer.from(PQ_POP_CONTEXT, 'utf8');
  try {
    return ml_dsa65.verify(params.signature, message, params.publicKey, { context });
  } catch {
    return false;
  }
}

/**
 * Validates and verifies a POST /v1/pq/proof submission per §2.3 & §3.2:
 * - Dogecoin mainnet P2PKH address validation
 * - alg === "mldsa65"
 * - strict base64 decoding & exact lengths (1952B pk, 3309B sig)
 * - SHA256(pk) === pk_hash
 * - |nowSec - pop_timestamp| <= 900s (15 min)
 * - optional txid format (64-char hex)
 * - FIPS 204 ML-DSA-65 signature verification with context "dogeuni-pq-registry-v1/pop"
 */
export function verifyPopSubmission(
  submission: Partial<PopProofSubmission>,
  options?: { nowSec?: number; maxSkewSec?: number }
): PopVerificationResult {
  const addr = submission.address ?? '';
  const addrCheck = validateDogeMainnetAddress(addr);
  if (!addrCheck.valid) {
    return { valid: false, errorCode: 'invalid_address', reason: addrCheck.reason };
  }
  if (addrCheck.addrType !== 'p2pkh') {
    return {
      valid: false,
      errorCode: 'invalid_address',
      reason: 'pq-registry v1 supports single-address P2PKH (D...) addresses only',
    };
  }

  if (submission.alg !== 'mldsa65') {
    return { valid: false, errorCode: 'invalid_proof', reason: 'unsupported alg (expected mldsa65)' };
  }

  if (typeof submission.pk_hash !== 'string' || !/^[0-9a-f]{64}$/.test(submission.pk_hash)) {
    return {
      valid: false,
      errorCode: 'invalid_proof',
      reason: 'pk_hash must be a 64-character lowercase hex string',
    };
  }

  if (
    typeof submission.pop_timestamp !== 'number' ||
    !Number.isSafeInteger(submission.pop_timestamp) ||
    submission.pop_timestamp <= 0
  ) {
    return {
      valid: false,
      errorCode: 'invalid_proof',
      reason: 'pop_timestamp must be a positive integer Unix timestamp in seconds',
    };
  }

  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkewSec = options?.maxSkewSec ?? POP_MAX_TIMESTAMP_SKEW_SEC;
  if (Math.abs(nowSec - submission.pop_timestamp) > maxSkewSec) {
    return {
      valid: false,
      errorCode: 'invalid_proof',
      reason: `pop_timestamp skew exceeds ${maxSkewSec} seconds`,
    };
  }

  let normalizedTxid: string | null = null;
  if (submission.txid !== undefined && submission.txid !== null && submission.txid !== '') {
    if (typeof submission.txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(submission.txid)) {
      return { valid: false, errorCode: 'invalid_proof', reason: 'txid must be a 64-character hex string' };
    }
    normalizedTxid = submission.txid.toLowerCase();
  }

  const pkBytes = typeof submission.pk_b64 === 'string' ? decodeStrictBase64(submission.pk_b64) : null;
  if (!pkBytes || pkBytes.length !== MLDSA65_PK_BYTES) {
    return {
      valid: false,
      errorCode: 'invalid_proof',
      reason: `pk_b64 must decode to exactly ${MLDSA65_PK_BYTES} bytes`,
    };
  }

  const computedPkHash = sha256Hex(pkBytes);
  const expectedBuf = Buffer.from(submission.pk_hash, 'hex');
  const computedBuf = Buffer.from(computedPkHash, 'hex');
  if (!crypto.timingSafeEqual(expectedBuf, computedBuf)) {
    return { valid: false, errorCode: 'invalid_proof', reason: 'SHA256(pk) does not match pk_hash' };
  }

  const sigBytes = typeof submission.pop_sig_b64 === 'string' ? decodeStrictBase64(submission.pop_sig_b64) : null;
  if (!sigBytes || sigBytes.length !== MLDSA65_SIG_BYTES) {
    return {
      valid: false,
      errorCode: 'invalid_proof',
      reason: `pop_sig_b64 must decode to exactly ${MLDSA65_SIG_BYTES} bytes`,
    };
  }

  const { message } = buildPopMessage(addr, submission.pk_hash, submission.pop_timestamp);
  const ok = verifyMlDsa65PopSignature({
    publicKey: pkBytes,
    signature: sigBytes,
    address: addr,
    pkHashHex: submission.pk_hash,
    timestampUnixSec: submission.pop_timestamp,
  });

  if (!ok) {
    return { valid: false, errorCode: 'invalid_proof', reason: 'ML-DSA-65 PoP signature verification failed' };
  }

  return {
    valid: true,
    address: addr,
    alg: 'mldsa65',
    pkHashHex: submission.pk_hash,
    pkB64: submission.pk_b64!,
    popSigB64: submission.pop_sig_b64!,
    popTimestamp: submission.pop_timestamp,
    txid: normalizedTxid,
    messageHex: message.toString('hex'),
  };
}
