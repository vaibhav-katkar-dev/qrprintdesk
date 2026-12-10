import crypto from 'node:crypto';
import { Db } from 'mongodb';
import { AdminUserDocument } from '../types.js';

export const ADMIN_USER_ROLES = new Set(['SUPER_ADMIN', 'FINANCE_ADMIN', 'ADMIN']);

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEYLEN = 64;

export function normalizeAdminEmail(email: string): string {
  return String(email || '').trim().toLowerCase();
}

export function isAllowedAdminRole(role: unknown): boolean {
  return ADMIN_USER_ROLES.has(String(role || '').trim().toUpperCase());
}

export function hashAdminPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(String(password), salt, KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${key.toString('hex')}`;
}

export function verifyAdminPassword(password: string, storedHash: string): boolean {
  try {
    const parts = String(storedHash || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const [, n, r, p, salt, hashHex] = parts;
    const key = crypto.scryptSync(String(password), salt, KEYLEN, {
      N: Number(n),
      r: Number(r),
      p: Number(p)
    });
    const expected = Buffer.from(hashHex, 'hex');
    return expected.length === key.length && crypto.timingSafeEqual(expected, key);
  } catch (_) {
    return false;
  }
}

export async function findActiveAdminUser(db: Db, email: string): Promise<AdminUserDocument | null> {
  const normalized = normalizeAdminEmail(email);
  if (!normalized) return null;
  const user = await db.collection<AdminUserDocument>('admin').findOne({ email: normalized });
  if (!user || user.isActive === false || !isAllowedAdminRole(user.role)) return null;
  return user;
}

export async function findActiveAdminByGoogle(db: Db, email: string, googleId?: string): Promise<AdminUserDocument | null> {
  const normalized = normalizeAdminEmail(email);
  if (!normalized) return null;
  const user = await db.collection<AdminUserDocument>('admin').findOne({
    $or: [{ email: normalized }, ...(googleId ? [{ googleId }] : [])]
  });
  if (!user || user.isActive === false || !isAllowedAdminRole(user.role)) return null;
  return user;
}

export async function markAdminGoogleLogin(db: Db, adminUser: AdminUserDocument, googleId: string, avatarUrl?: string): Promise<void> {
  const $set: Record<string, unknown> = { lastLoginAt: new Date(), updatedAt: new Date() };
  if (googleId) $set.googleId = googleId;
  if (avatarUrl) $set.avatarUrl = avatarUrl;
  await db.collection('admin').updateOne({ _id: adminUser._id }, { $set });
}
