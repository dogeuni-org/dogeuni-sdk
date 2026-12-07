import fs from 'node:fs';
import path from 'node:path';
import {
  buildDpq1OpReturn,
  buildPopMessage,
  deriveMlDsa65FromBip39Seed,
  parseDpq1OpReturn,
  sha256Hex,
  signPopProof,
  validateDogeMainnetAddress,
  verifyPopSubmission,
} from '../src';

interface KeyVector {
  name: string;
  mnemonic: string;
  bip39_seed_hex: string;
  derivation_path: string;
  dogecoin_address: string;
  hkdf_salt: string;
  hkdf_info: string;
  pq_seed_hex: string;
  alg: string;
  pk_len: number;
  pk_b64: string;
  pk_hash_hex: string;
  op_return_payload_hex: string;
  op_return_script_hex: string;
  pop_context: string;
  pop_timestamp: number;
  pop_preimage_hex: string;
  pop_message_hex: string;
  pop_sig_len: number;
  pop_sig_b64: string;
}

interface OpReturnCase {
  name: string;
  script_hex: string;
  valid: boolean;
  alg?: number;
  pk_hash_hex?: string;
  reason?: string;
}

interface PqRegistryVectors {
  spec_version: string;
  key_vectors: KeyVector[];
  op_return_cases: OpReturnCase[];
}

const VECTORS_PATH =
  process.env.PQ_VECTORS_PATH ??
  '/Users/dogesong/Documents/workspace/dogeuni-node/docs/testdata/pq_registry_vectors.json';

function loadVectors(): PqRegistryVectors {
  const resolved = path.resolve(VECTORS_PATH);
  return JSON.parse(fs.readFileSync(resolved, 'utf8')) as PqRegistryVectors;
}

function flipOneBitInBase64(b64: string, byteIndex: number = 10, bitMask: number = 0x01): string {
  const buf = Buffer.from(b64, 'base64');
  buf[byteIndex] ^= bitMask;
  return buf.toString('base64');
}

const vectors = loadVectors();

describe('DPQ1 OP_RETURN parser (all 7 op_return_cases from pq_registry_vectors.json)', () => {
  test('vector file contains all 7 op_return_cases', () => {
    expect(vectors.op_return_cases).toHaveLength(7);
  });

  test.each(vectors.op_return_cases)('case "$name" (valid=$valid)', (tc) => {
    const parsed = parseDpq1OpReturn(tc.script_hex);
    expect(parsed.valid).toBe(tc.valid);
    if (tc.valid) {
      if (!parsed.valid) throw new Error('expected valid');
      expect(parsed.alg).toBe(tc.alg);
      expect(parsed.algName).toBe('mldsa65');
      expect(parsed.pkHashHex).toBe(tc.pk_hash_hex);
      expect(parsed.scriptHex).toBe(tc.script_hex);
    } else {
      if (parsed.valid) throw new Error('expected invalid');
      expect(parsed.reason.length).toBeGreaterThan(0);
      if (tc.reason) {
        expect(parsed.reason).toBe(tc.reason);
      }
    }
  });
});

describe('ML-DSA-65 cross-language derivation & PoP verification (both key_vectors)', () => {
  test('vector file contains 2 key_vectors', () => {
    expect(vectors.key_vectors).toHaveLength(2);
  });

  describe.each(vectors.key_vectors)('vector "$name" ($dogecoin_address)', (vec) => {
    test('validates Dogecoin mainnet P2PKH address', () => {
      const check = validateDogeMainnetAddress(vec.dogecoin_address);
      expect(check.valid).toBe(true);
      if (check.valid) {
        expect(check.addrType).toBe('p2pkh');
      }
    });

    test('derives byte-for-byte identical pq_seed, pk_b64, pk_hash_hex, op_return_script_hex, and pop_message_hex', () => {
      const bip39Seed = Buffer.from(vec.bip39_seed_hex, 'hex');
      const derived = deriveMlDsa65FromBip39Seed(bip39Seed, {
        salt: vec.hkdf_salt,
        info: vec.hkdf_info,
      });

      expect(Buffer.from(derived.pqSeed).toString('hex')).toBe(vec.pq_seed_hex);
      expect(derived.publicKey.length).toBe(vec.pk_len);
      expect(derived.pkB64).toBe(vec.pk_b64);
      expect(derived.pkHashHex).toBe(vec.pk_hash_hex);
      expect(buildDpq1OpReturn(derived.pkHashHex)).toBe(vec.op_return_script_hex);

      const { preimage, message } = buildPopMessage(
        vec.dogecoin_address,
        vec.pk_hash_hex,
        vec.pop_timestamp
      );
      expect(preimage.toString('hex')).toBe(vec.pop_preimage_hex);
      expect(message.toString('hex')).toBe(vec.pop_message_hex);
    });

    test('verifies Go-generated ML-DSA-65 PoP signature positively', () => {
      const result = verifyPopSubmission(
        {
          address: vec.dogecoin_address,
          alg: vec.alg,
          pk_b64: vec.pk_b64,
          pk_hash: vec.pk_hash_hex,
          pop_timestamp: vec.pop_timestamp,
          pop_sig_b64: vec.pop_sig_b64,
        },
        { nowSec: vec.pop_timestamp }
      );
      expect(result.valid).toBe(true);
    });

    test('TS-generated ML-DSA-65 PoP signature verifies cleanly', () => {
      const derived = deriveMlDsa65FromBip39Seed(Buffer.from(vec.bip39_seed_hex, 'hex'));
      const sig = signPopProof(
        derived.secretKey,
        vec.dogecoin_address,
        vec.pk_hash_hex,
        vec.pop_timestamp
      );
      expect(sig.length).toBe(vec.pop_sig_len);

      const result = verifyPopSubmission(
        {
          address: vec.dogecoin_address,
          alg: 'mldsa65',
          pk_b64: derived.pkB64,
          pk_hash: derived.pkHashHex,
          pop_timestamp: vec.pop_timestamp,
          pop_sig_b64: Buffer.from(sig).toString('base64'),
        },
        { nowSec: vec.pop_timestamp }
      );
      expect(result.valid).toBe(true);
    });

    test('rejects 1-bit tampered pop_sig_b64 with invalid_proof', () => {
      const tamperedSig = flipOneBitInBase64(vec.pop_sig_b64, 42, 0x01);
      const result = verifyPopSubmission(
        {
          address: vec.dogecoin_address,
          alg: vec.alg,
          pk_b64: vec.pk_b64,
          pk_hash: vec.pk_hash_hex,
          pop_timestamp: vec.pop_timestamp,
          pop_sig_b64: tamperedSig,
        },
        { nowSec: vec.pop_timestamp }
      );
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.errorCode).toBe('invalid_proof');
      }
    });

    test('rejects 1-bit tampered pk_b64 (both original and recomputed pk_hash) with invalid_proof', () => {
      const tamperedPk = flipOneBitInBase64(vec.pk_b64, 15, 0x01);

      // Case 1: original pk_hash -> SHA256(pk) != pk_hash
      const mismatchRes = verifyPopSubmission(
        {
          address: vec.dogecoin_address,
          alg: vec.alg,
          pk_b64: tamperedPk,
          pk_hash: vec.pk_hash_hex,
          pop_timestamp: vec.pop_timestamp,
          pop_sig_b64: vec.pop_sig_b64,
        },
        { nowSec: vec.pop_timestamp }
      );
      expect(mismatchRes.valid).toBe(false);
      if (!mismatchRes.valid) {
        expect(mismatchRes.errorCode).toBe('invalid_proof');
      }

      // Case 2: recomputed pk_hash matching tampered pk -> ML-DSA-65 verify fails
      const recomputedHash = sha256Hex(Buffer.from(tamperedPk, 'base64'));
      const sigFailRes = verifyPopSubmission(
        {
          address: vec.dogecoin_address,
          alg: vec.alg,
          pk_b64: tamperedPk,
          pk_hash: recomputedHash,
          pop_timestamp: vec.pop_timestamp,
          pop_sig_b64: vec.pop_sig_b64,
        },
        { nowSec: vec.pop_timestamp }
      );
      expect(sigFailRes.valid).toBe(false);
      if (!sigFailRes.valid) {
        expect(sigFailRes.errorCode).toBe('invalid_proof');
      }
    });

    test('rejects timestamp skew > 15 minutes (901s) with invalid_proof', () => {
      const result = verifyPopSubmission(
        {
          address: vec.dogecoin_address,
          alg: vec.alg,
          pk_b64: vec.pk_b64,
          pk_hash: vec.pk_hash_hex,
          pop_timestamp: vec.pop_timestamp,
          pop_sig_b64: vec.pop_sig_b64,
        },
        { nowSec: vec.pop_timestamp + 901 }
      );
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.errorCode).toBe('invalid_proof');
      }
    });
  });
});
