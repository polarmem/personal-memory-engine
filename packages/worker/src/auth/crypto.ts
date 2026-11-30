import type { WorkerEnv } from '../env.js';

const utf8 = new TextEncoder();
const randomBytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));
const toHex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const isHex = (s: string) => s.length > 0 && s.length % 2 === 0 && !/[^a-f0-9]/i.test(s);

function fromHex(s: string) {
  if (!isHex(s)) throw new TypeError('Invalid hex encoding');
  return Uint8Array.from({ length: s.length / 2 }, (_, i) => parseInt(s.slice(i * 2, i * 2 + 2), 16));
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const fromBase64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export function generateId(prefix = ''): string {
  if (prefix.length > 91 || /[^A-Za-z0-9_-]/.test(prefix)) throw new TypeError('Invalid ID prefix');
  const uuid = crypto.randomUUID();
  return prefix ? `${prefix}_${uuid}` : uuid;
}

export function generateOpaqueToken(): string {
  return base64(randomBytes(32)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? utf8.encode(input) : new Uint8Array(input);
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || !isHex(a) || !isHex(b)) return false;
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

async function passwordDigest(password: string, iterations: number, saltHex: string) {
  const key = await crypto.subtle.importKey('raw', utf8.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(saltHex), iterations }, key, 256);
  return toHex(new Uint8Array(bits));
}

interface PasswordRecord { iterations: number; saltHex: string; hashHex: string }

export async function hashPassword(password: string, iterations = 100000): Promise<PasswordRecord & { algo: string }> {
  if (!Number.isSafeInteger(iterations) || iterations > 0xffffffff) throw new RangeError('Invalid PBKDF2 iterations');
  iterations = Math.max(10000, iterations);
  const saltHex = toHex(randomBytes(16));
  return { algo: 'pbkdf2-sha256', iterations, saltHex, hashHex: await passwordDigest(password, iterations, saltHex) };
}

export async function verifyPassword(password: string, record: PasswordRecord): Promise<boolean> {
  const { iterations, saltHex, hashHex } = record;
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 0xffffffff || saltHex.length !== 32 || !isHex(saltHex) || hashHex.length !== 64 || !isHex(hashHex)) return false;
  return timingSafeEqualHex(await passwordDigest(password, iterations, saltHex), hashHex);
}

function aesKey(hex: string, usage: 'encrypt' | 'decrypt') {
  if (hex.length !== 64) throw new TypeError('Expected a 256-bit master key');
  return crypto.subtle.importKey('raw', fromHex(hex), 'AES-GCM', false, [usage]);
}

interface EncryptedSecret { ivB64: string; ciphertextB64: string; aadContext: string }

export async function encryptSecret(plaintext: string, masterKeyHex: string, keyId: string, aadContext: string): Promise<EncryptedSecret & { keyId: string }> {
  const iv = randomBytes(12);
  const params = { name: 'AES-GCM', iv, additionalData: utf8.encode(aadContext) };
  const ciphertext = await crypto.subtle.encrypt(params, await aesKey(masterKeyHex, 'encrypt'), utf8.encode(plaintext));
  return { keyId, ivB64: base64(iv), ciphertextB64: base64(new Uint8Array(ciphertext)), aadContext };
}

export async function decryptSecret(record: EncryptedSecret, masterKeyHex: string): Promise<string> {
  const iv = fromBase64(record.ivB64);
  if (iv.length !== 12) throw new TypeError('Invalid AES-GCM IV');
  const params = { name: 'AES-GCM', iv, additionalData: utf8.encode(record.aadContext) };
  const plaintext = await crypto.subtle.decrypt(params, await aesKey(masterKeyHex, 'decrypt'), fromBase64(record.ciphertextB64));
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext);
}

export function resolveMasterKeyHex(env: WorkerEnv): string {
  const key = env.PME_ENCRYPTION_KEY;
  // Public deterministic fixture for local development only. Never enable in production.
  if (key === undefined && env.PME_LOCAL_DEV === '1') return '504d452d'.repeat(8);
  if (key?.length !== 64 || !isHex(key)) throw new Error('PME_ENCRYPTION_KEY must contain 64 hex digits');
  return key.toLowerCase();
}
