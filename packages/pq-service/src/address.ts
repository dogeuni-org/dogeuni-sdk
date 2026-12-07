import crypto from 'node:crypto';

export type DogeAddressType = 'p2pkh' | 'p2sh';

export type AddressValidationResult =
  | {
      valid: true;
      address: string;
      addrType: DogeAddressType;
      version: number;
      hash160Hex: string;
    }
  | {
      valid: false;
      reason: string;
    };

export interface ExtractedPubkeyInfo {
  pubkeyHex: string;
  pubkeyType: 'compressed' | 'uncompressed';
  maskedPreview: string;
}

export const DOGE_MAINNET_P2PKH_VERSION = 0x1e; // 30 -> 'D...'
export const DOGE_MAINNET_P2SH_VERSION = 0x16; // 22 -> '9...' / 'A...'

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, number>();
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  BASE58_MAP.set(BASE58_ALPHABET[i], i);
}

function sha256(buf: Uint8Array): Buffer {
  return crypto.createHash('sha256').update(buf).digest();
}

function doubleSha256(buf: Uint8Array): Buffer {
  return sha256(sha256(buf));
}

export function decodeBase58(input: string): Buffer | null {
  if (!input || typeof input !== 'string') return null;

  let zeros = 0;
  while (zeros < input.length && input[zeros] === '1') {
    zeros++;
  }

  const size = Math.floor(((input.length - zeros) * 733) / 1000) + 1;
  const b256 = new Uint8Array(size);

  for (let i = zeros; i < input.length; i++) {
    const val = BASE58_MAP.get(input[i]);
    if (val === undefined) return null;
    let carry = val;
    for (let j = size - 1; j >= 0; j--) {
      carry += 58 * b256[j];
      b256[j] = carry & 0xff;
      carry >>= 8;
    }
    if (carry !== 0) return null;
  }

  let it = 0;
  while (it < size && b256[it] === 0) {
    it++;
  }

  const out = Buffer.alloc(zeros + (size - it));
  out.fill(0, 0, zeros);
  for (let i = zeros; it < size; i++, it++) {
    out[i] = b256[it];
  }
  return out;
}

export function encodeBase58(input: Uint8Array): string {
  if (input.length === 0) return '';

  let zeros = 0;
  while (zeros < input.length && input[zeros] === 0) {
    zeros++;
  }

  const size = Math.floor(((input.length - zeros) * 138) / 100) + 1;
  const b58 = new Uint8Array(size);

  for (let i = zeros; i < input.length; i++) {
    let carry = input[i];
    for (let j = size - 1; j >= 0; j--) {
      carry += 256 * b58[j];
      b58[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
  }

  let it = 0;
  while (it < size && b58[it] === 0) {
    it++;
  }

  let result = '1'.repeat(zeros);
  for (; it < size; it++) {
    result += BASE58_ALPHABET[b58[it]];
  }
  return result;
}

export function decodeBase58Check(input: string): Buffer | null {
  const decoded = decodeBase58(input);
  if (!decoded || decoded.length < 5) return null;

  const payload = decoded.subarray(0, decoded.length - 4);
  const checksum = decoded.subarray(decoded.length - 4);
  const expected = doubleSha256(payload).subarray(0, 4);
  if (!checksum.equals(expected)) return null;
  return payload;
}

export function encodeBase58Check(payload: Uint8Array): string {
  const checksum = doubleSha256(payload).subarray(0, 4);
  const combined = Buffer.concat([Buffer.from(payload), checksum]);
  return encodeBase58(combined);
}

export function encodeDogeP2pkhAddress(hash160: Uint8Array): string {
  if (hash160.length !== 20) {
    throw new Error('hash160 must be 20 bytes');
  }
  const payload = Buffer.alloc(21);
  payload[0] = DOGE_MAINNET_P2PKH_VERSION;
  Buffer.from(hash160).copy(payload, 1);
  return encodeBase58Check(payload);
}

export function encodeDogeP2shAddress(hash160: Uint8Array): string {
  if (hash160.length !== 20) {
    throw new Error('hash160 must be 20 bytes');
  }
  const payload = Buffer.alloc(21);
  payload[0] = DOGE_MAINNET_P2SH_VERSION;
  Buffer.from(hash160).copy(payload, 1);
  return encodeBase58Check(payload);
}

export function validateDogeMainnetAddress(address: string): AddressValidationResult {
  if (typeof address !== 'string' || address.length === 0) {
    return { valid: false, reason: 'address is empty' };
  }
  if (address !== address.trim()) {
    return { valid: false, reason: 'address contains surrounding whitespace' };
  }

  const payload = decodeBase58Check(address);
  if (!payload) {
    return { valid: false, reason: 'invalid Base58Check encoding or checksum' };
  }
  if (payload.length !== 21) {
    return { valid: false, reason: 'invalid address payload length' };
  }

  const version = payload[0];
  const hash160Hex = payload.subarray(1, 21).toString('hex');

  if (version === DOGE_MAINNET_P2PKH_VERSION) {
    return { valid: true, address, addrType: 'p2pkh', version, hash160Hex };
  }
  if (version === DOGE_MAINNET_P2SH_VERSION) {
    return { valid: true, address, addrType: 'p2sh', version, hash160Hex };
  }

  return {
    valid: false,
    reason: `unsupported Dogecoin mainnet address version byte: 0x${version.toString(16).padStart(2, '0')}`,
  };
}

/**
 * Extracts a single-address Dogecoin mainnet P2PKH address from a scriptPubKey hex.
 * Strictly requires canonical 25-byte P2PKH: OP_DUP OP_HASH160 PUSH20 <20B> OP_EQUALVERIFY OP_CHECKSIG.
 */
export function extractP2pkhAddressFromScriptPubKey(scriptPubKeyHex: string): string | null {
  if (typeof scriptPubKeyHex !== 'string' || !/^[0-9a-fA-F]{50}$/.test(scriptPubKeyHex)) {
    return null;
  }
  const hex = scriptPubKeyHex.toLowerCase();
  if (!hex.startsWith('76a914') || !hex.endsWith('88ac')) {
    return null;
  }
  const hash160 = Buffer.from(hex.slice(6, 46), 'hex');
  return encodeDogeP2pkhAddress(hash160);
}

/**
 * Extracts the exposed secp256k1 public key from a standard P2PKH scriptSig hex (<sig> <pubkey>).
 */
export function extractPubkeyFromP2pkhScriptSig(scriptSigHex: string): ExtractedPubkeyInfo | null {
  if (typeof scriptSigHex !== 'string' || scriptSigHex.length === 0 || scriptSigHex.length % 2 !== 0) {
    return null;
  }
  if (!/^[0-9a-fA-F]+$/.test(scriptSigHex)) {
    return null;
  }
  const buf = Buffer.from(scriptSigHex, 'hex');
  let offset = 0;
  const pushes: Buffer[] = [];

  while (offset < buf.length) {
    const op = buf[offset++];
    let len = 0;
    if (op >= 1 && op <= 0x4b) {
      len = op;
    } else if (op === 0x4c) {
      if (offset + 1 > buf.length) return null;
      len = buf[offset++];
    } else if (op === 0x4d) {
      if (offset + 2 > buf.length) return null;
      len = buf.readUInt16LE(offset);
      offset += 2;
    } else {
      return null;
    }
    if (offset + len > buf.length) return null;
    pushes.push(buf.subarray(offset, offset + len));
    offset += len;
  }

  if (pushes.length !== 2) return null;
  const pub = pushes[1];
  if (pub.length === 33 && (pub[0] === 0x02 || pub[0] === 0x03)) {
    const pubkeyHex = pub.toString('hex');
    return {
      pubkeyHex,
      pubkeyType: 'compressed',
      maskedPreview: `${pubkeyHex.slice(0, 8)}...${pubkeyHex.slice(-8)}`,
    };
  }
  if (pub.length === 65 && pub[0] === 0x04) {
    const pubkeyHex = pub.toString('hex');
    return {
      pubkeyHex,
      pubkeyType: 'uncompressed',
      maskedPreview: `${pubkeyHex.slice(0, 8)}...${pubkeyHex.slice(-8)}`,
    };
  }
  return null;
}

export function formatKoinuToDoge(koinu: bigint | string): string {
  const value = typeof koinu === 'bigint' ? koinu : BigInt(koinu);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / 100_000_000n;
  const frac = (abs % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  const formatted = frac.length > 0 ? `${whole.toString()}.${frac}` : whole.toString();
  return negative ? `-${formatted}` : formatted;
}
