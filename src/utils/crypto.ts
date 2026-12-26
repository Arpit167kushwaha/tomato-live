import crypto from 'node:crypto';
import jwt, { SignOptions } from 'jsonwebtoken';
import { AuthPayload } from '../types/domain';

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, keyHex] = stored.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

export function signToken(payload: AuthPayload, secret: string, expiresIn: string): string {
  const options: SignOptions = {
    expiresIn: expiresIn as SignOptions['expiresIn'],
  };
  return jwt.sign(payload, secret, options);
}

export function verifyToken(token: string, secret: string): AuthPayload {
  const decoded = jwt.verify(token, secret);
  if (typeof decoded === 'string' || !decoded.sub || !decoded.role) {
    throw new Error('Invalid token payload');
  }
  return decoded as unknown as AuthPayload;
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function canonicalJsonHash(value: unknown): string {
  const canonical = stableStringify(value);
  return sha256Hex(canonical);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function computeWebhookSignature(
  secret: string,
  timestampUnix: number,
  rawBody: string | Buffer
): string {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(`${timestampUnix}.`);
  hmac.update(rawBody);
  return hmac.digest('hex');
}

export interface ParsedSignatureHeader {
  timestampUnix: number;
  signatures: string[];
}

export function parseSignatureHeader(header: string): ParsedSignatureHeader | null {
  const parts = header.split(',').map((p) => p.trim());
  let timestampUnix: number | null = null;
  const signatures: string[] = [];

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key === 't' && /^\d+$/.test(val)) {
      timestampUnix = Number.parseInt(val, 10);
    } else if (key === 'v1' && /^[0-9a-fA-F]+$/.test(val)) {
      signatures.push(val.toLowerCase());
    }
  }

  if (timestampUnix === null || signatures.length === 0) {
    return null;
  }
  return { timestampUnix, signatures };
}

export function verifyWebhookSignature(
  secret: string,
  header: string | undefined,
  rawBody: Buffer,
  toleranceSeconds: number,
  nowUnix: number = Math.floor(Date.now() / 1000)
): { ok: true; timestampUnix: number } | { ok: false; reason: 'MISSING' | 'MALFORMED' | 'EXPIRED' | 'INVALID' } {
  if (!header) return { ok: false, reason: 'MISSING' };
  const parsed = parseSignatureHeader(header);
  if (!parsed) return { ok: false, reason: 'MALFORMED' };

  if (Math.abs(nowUnix - parsed.timestampUnix) > toleranceSeconds) {
    return { ok: false, reason: 'EXPIRED' };
  }

  const expectedHex = computeWebhookSignature(secret, parsed.timestampUnix, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const candidate of parsed.signatures) {
    const candidateBuf = Buffer.from(candidate, 'hex');
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return { ok: true, timestampUnix: parsed.timestampUnix };
    }
  }

  return { ok: false, reason: 'INVALID' };
}
