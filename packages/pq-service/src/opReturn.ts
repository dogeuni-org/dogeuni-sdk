export const DPQ1_MAGIC_ASCII = 'DPQ1';
export const DPQ1_MAGIC_BYTES = Buffer.from([0x44, 0x50, 0x51, 0x31]);
export const DPQ1_VERSION = 0x01;
export const DPQ1_ALG_MLDSA65 = 0x01;
export const DPQ1_PAYLOAD_LEN = 40;
export const DPQ1_SCRIPT_LEN = 42;

export const SUPPORTED_ALG_MAP: Record<number, 'mldsa65'> = {
  [DPQ1_ALG_MLDSA65]: 'mldsa65',
};

export type Dpq1ParseResult =
  | {
      valid: true;
      magic: 'DPQ1';
      version: number;
      alg: number;
      algName: 'mldsa65';
      flags: number;
      pkHashHex: string;
      payloadHex: string;
      scriptHex: string;
    }
  | {
      valid: false;
      reason: string;
    };

/**
 * Strictly parses a canonical 42-byte DPQ1 OP_RETURN scriptPubKey:
 *   0x6a 0x28 "DPQ1" <version=0x01> <alg=0x01> <flags=0x0000> <32B pk_hash>
 */
export function parseDpq1OpReturn(scriptHex: string): Dpq1ParseResult {
  if (typeof scriptHex !== 'string' || scriptHex.length === 0 || scriptHex.length % 2 !== 0) {
    return { valid: false, reason: 'invalid hex string' };
  }
  if (!/^[0-9a-fA-F]+$/.test(scriptHex)) {
    return { valid: false, reason: 'non-hex characters in script' };
  }

  const normalized = scriptHex.toLowerCase();
  const buf = Buffer.from(normalized, 'hex');

  if (buf.length < 2) {
    return { valid: false, reason: 'script too short' };
  }
  if (buf[0] !== 0x6a) {
    return { valid: false, reason: 'first opcode must be OP_RETURN (0x6a)' };
  }
  if (buf[1] === 0x4c || buf[1] === 0x4d || buf[1] === 0x4e) {
    return { valid: false, reason: 'non-canonical push opcode (must be 0x28)' };
  }
  if (buf[1] !== DPQ1_PAYLOAD_LEN || buf.length !== DPQ1_SCRIPT_LEN) {
    return { valid: false, reason: 'payload length != 40' };
  }

  const payload = buf.subarray(2);
  if (!payload.subarray(0, 4).equals(DPQ1_MAGIC_BYTES)) {
    return { valid: false, reason: 'magic != DPQ1' };
  }

  const version = payload[4];
  if (version !== DPQ1_VERSION) {
    return { valid: false, reason: 'version != 0x01' };
  }

  const alg = payload[5];
  const algName = SUPPORTED_ALG_MAP[alg];
  if (!algName) {
    return { valid: false, reason: 'unsupported alg' };
  }

  const flags = payload.readUInt16BE(6);
  if (flags !== 0) {
    return { valid: false, reason: 'reserved flags must be 0x0000' };
  }

  const pkHashHex = payload.subarray(8, 40).toString('hex');
  return {
    valid: true,
    magic: 'DPQ1',
    version,
    alg,
    algName,
    flags,
    pkHashHex,
    payloadHex: payload.toString('hex'),
    scriptHex: normalized,
  };
}

/**
 * Builds the canonical 42-byte DPQ1 OP_RETURN scriptPubKey hex for a 32-byte pk_hash.
 */
export function buildDpq1OpReturn(pkHashHex: string, alg: number = DPQ1_ALG_MLDSA65): string {
  if (!/^[0-9a-fA-F]{64}$/.test(pkHashHex)) {
    throw new Error('pkHashHex must be 64 hex characters (32 bytes)');
  }
  if (!SUPPORTED_ALG_MAP[alg]) {
    throw new Error(`unsupported alg: ${alg}`);
  }
  const header = Buffer.from([
    0x6a,
    DPQ1_PAYLOAD_LEN,
    0x44,
    0x50,
    0x51,
    0x31,
    DPQ1_VERSION,
    alg,
    0x00,
    0x00,
  ]);
  return Buffer.concat([header, Buffer.from(pkHashHex.toLowerCase(), 'hex')]).toString('hex');
}
