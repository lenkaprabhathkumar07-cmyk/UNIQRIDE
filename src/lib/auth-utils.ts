import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getSupabaseAdmin, isSupabaseServerConfigured } from './supabase-admin.ts';

function resolveSessionSecret(): string {
  const configured = (process.env.SESSION_SECRET || process.env.AUTH_SESSION_SECRET || '').trim();
  if (configured) return configured;
  const serviceRole = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (serviceRole) {
    // Isolate an HMAC subkey so serverless lambdas share a stable signing key when SESSION_SECRET is unset
    return crypto.createHmac('sha256', 'uniqride-session-subkey-v1').update(serviceRole).digest('hex');
  }
  return crypto.randomBytes(32).toString('hex');
}

const SESSION_SECRET = resolveSessionSecret();

export interface SessionPayload {
  profileId: number;
  role: 'student' | 'driver' | 'admin';
  email: string;
  tokenVersion?: number;
  exp: number;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function signSessionToken(payload: Omit<SessionPayload, 'exp'>, ttlSeconds = 60 * 60 * 24 * 7): string {
  const fullPayload: SessionPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifySessionToken(token: string): SessionPayload | null {
  try {
    const [encoded, sig] = token.split('.');
    if (!encoded || !sig) return null;
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!parsed || typeof parsed.profileId !== 'number' || !parsed.role || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function generateFourDigitOtp(): string {
  return String(crypto.randomInt(1000, 10000));
}

export function generateBookingCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    suffix += chars[crypto.randomInt(0, chars.length)];
  }
  return `UQ-${suffix}`;
}

export const UPLOAD_DIR = process.env.VERCEL
  ? path.resolve(os.tmpdir(), 'uniqride-uploads')
  : path.resolve(process.cwd(), 'uploads');

export function ensureUploadDir(): boolean {
  try {
    if (!fs.existsSync(UPLOAD_DIR)) {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    }
    return true;
  } catch {
    return false;
  }
}

const ALLOWED_MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

const STORAGE_BUCKET = 'uniqride-uploads';
let bucketReady = false;

async function ensureStorageBucket(): Promise<boolean> {
  if (bucketReady) return true;
  const supabaseAdmin = getSupabaseAdmin();
  if (!supabaseAdmin) return false;
  try {
    const { data: existing, error: getErr } = await supabaseAdmin.storage.getBucket(STORAGE_BUCKET);
    if (!getErr && existing) {
      bucketReady = true;
      return true;
    }
    const { error: createErr } = await supabaseAdmin.storage.createBucket(STORAGE_BUCKET, {
      public: true,
      fileSizeLimit: 8 * 1024 * 1024,
      allowedMimeTypes: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'],
    });
    if (!createErr || /already exists/i.test(createErr.message)) {
      bucketReady = true;
      return true;
    }
  } catch {
    // Fall back gracefully
  }
  return false;
}

export async function saveBase64Image(dataUri: string, category: string): Promise<string> {
  const match = dataUri.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    throw new Error('Invalid image format. Only JPEG, PNG, and WebP images are allowed.');
  }
  const mime = match[1].toLowerCase();
  const ext = ALLOWED_MIME_EXT[mime];
  if (!ext) {
    throw new Error('Unsupported image MIME type.');
  }
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.byteLength === 0 || buffer.byteLength > 8 * 1024 * 1024) {
    throw new Error('Image size must be between 1 byte and 8 MB.');
  }
  const safeCategory = category.replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'doc';
  const filename = `${safeCategory}_${crypto.randomUUID()}${ext}`;

  // 1. Prefer Supabase Storage so uploaded KYC & payment proofs persist across serverless invocations
  if (isSupabaseServerConfigured()) {
    const supabaseAdmin = getSupabaseAdmin();
    if (supabaseAdmin && (await ensureStorageBucket())) {
      const objectPath = `${safeCategory}/${filename}`;
      const { error: uploadErr } = await supabaseAdmin.storage
        .from(STORAGE_BUCKET)
        .upload(objectPath, buffer, {
          contentType: mime === 'image/jpg' ? 'image/jpeg' : mime,
          cacheControl: '3600',
          upsert: false,
        });
      if (!uploadErr) {
        const { data: publicData } = supabaseAdmin.storage.from(STORAGE_BUCKET).getPublicUrl(objectPath);
        if (publicData?.publicUrl) {
          return publicData.publicUrl;
        }
      }
    }
  }

  // 2. Local persistent filesystem fallback when not running in ephemeral Vercel serverless runtime
  if (!process.env.VERCEL && ensureUploadDir()) {
    try {
      const resolved = path.resolve(UPLOAD_DIR, filename);
      if (!resolved.startsWith(UPLOAD_DIR + path.sep)) {
        throw new Error('Invalid upload path.');
      }
      fs.writeFileSync(resolved, buffer);
      return `/api/uploads/${filename}`;
    } catch {
      // Fall through to validated data URI if disk is read-only
    }
  }

  // 3. Serverless read-only fallback: persist validated compressed image directly in PostgreSQL
  return dataUri;
}
