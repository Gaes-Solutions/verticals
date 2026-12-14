import { createHash, randomBytes } from "node:crypto";
import { type AdminUser, type MasterPrismaClient, masterPrisma } from "@gaespos/db";
import { verify as verifyArgon2 } from "@node-rs/argon2";
import { authenticator } from "otplib";
import { decryptSecret, encryptSecret, shouldReencryptSecret } from "../../lib/field-encryption.js";
import { consumeBackupCode, generateBackupCodes, hashBackupCodes } from "../../lib/mfa-backup.js";

const REFRESH_TOKEN_BYTES = 48;
const TOTP_ISSUER = "GaesSoft Admin";
const TOTP_STEP_SECONDS = 30;

// 2FA TOTP forzoso (decisión Flujo 10): primer login enrola, después siempre reta.

export function generateTotpSecret(): string {
  return authenticator.generateSecret();
}

export function totpKeyUri(email: string, secret: string): string {
  return authenticator.keyuri(email, TOTP_ISSUER, secret);
}

export function verifyTotpCode(code: string, secret: string): boolean {
  try {
    return authenticator.verify({ token: code, secret });
  } catch {
    return false;
  }
}

/**
 * Verifica un TOTP y devuelve el time-step absoluto que aceptó (o null si es inválido),
 * para poder rechazar reuso del mismo código dentro de su ventana de validez.
 */
export function verifyTotpStep(code: string, secret: string): number | null {
  try {
    const delta = authenticator.checkDelta(code, secret);
    if (delta === null) return null;
    return Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS) + delta;
  } catch {
    return null;
  }
}

/** Guarda un secret TOTP pendiente de verificar (se confirma en /mfa/activate). */
export async function setPendingMfaSecret(
  adminUserId: string,
  secret: string,
  client: MasterPrismaClient = masterPrisma,
): Promise<void> {
  const storedSecret = encryptSecret(secret, `master:adminUser:${adminUserId}:mfaSecret`);
  await client.adminUser.update({
    where: { id: adminUserId },
    data: { mfaSecret: storedSecret, mfaVerifiedAt: null },
  });
}

async function decodeAdminMfa<T extends { id: string; mfaSecret: string | null }>(
  admin: T,
  client: MasterPrismaClient,
): Promise<T> {
  if (!admin.mfaSecret) return admin;
  const context = `master:adminUser:${admin.id}:mfaSecret`;
  const plaintext = decryptSecret(admin.mfaSecret, context);
  if (shouldReencryptSecret(admin.mfaSecret)) {
    const original = admin.mfaSecret;
    const encrypted = encryptSecret(plaintext, context);
    await client.adminUser.updateMany({
      where: { id: admin.id, mfaSecret: original },
      data: { mfaSecret: encrypted },
    });
  }
  return { ...admin, mfaSecret: plaintext };
}

export async function loadAdminMfaById(
  adminUserId: string,
  client: MasterPrismaClient = masterPrisma,
): Promise<AdminUser | null> {
  const admin = await client.adminUser.findUnique({ where: { id: adminUserId } });
  return admin ? decodeAdminMfa(admin, client) : null;
}

export async function markMfaVerified(
  adminUserId: string,
  usedStep: number,
  client: MasterPrismaClient = masterPrisma,
): Promise<void> {
  await client.adminUser.update({
    where: { id: adminUserId },
    data: { mfaVerifiedAt: new Date(), mfaLastStep: usedStep },
  });
}

/** Registra el último time-step TOTP consumido (uso único: rechaza replays dentro de la ventana). */
export async function recordMfaStep(
  adminUserId: string,
  usedStep: number,
  client: MasterPrismaClient = masterPrisma,
): Promise<void> {
  await client.adminUser.update({
    where: { id: adminUserId },
    data: { mfaLastStep: usedStep },
  });
}

/** Genera y guarda nuevos códigos de respaldo; devuelve los códigos en claro (mostrar 1 vez). */
export async function resetAdminBackupCodes(
  adminUserId: string,
  client: MasterPrismaClient = masterPrisma,
): Promise<string[]> {
  const plain = generateBackupCodes();
  const hashed = await hashBackupCodes(plain);
  await client.adminUser.update({
    where: { id: adminUserId },
    data: { mfaBackupCodes: hashed },
  });
  return plain;
}

/** Intenta consumir un código de respaldo; si acierta lo invalida y devuelve true. */
export async function consumeAdminBackupCode(
  admin: AdminUser,
  code: string,
  client: MasterPrismaClient = masterPrisma,
): Promise<boolean> {
  const { ok, remaining, matchedHash } = await consumeBackupCode(admin.mfaBackupCodes, code);
  if (!ok || !matchedHash) return false;
  const result = await client.adminUser.updateMany({
    where: { id: admin.id, mfaBackupCodes: { has: matchedHash } },
    data: { mfaBackupCodes: remaining },
  });
  return result.count === 1;
}

export function hashRefreshToken(plaintext: string): string {
  return createHash("sha256").update(plaintext).digest("hex");
}

export function generateRefreshToken(): string {
  return randomBytes(REFRESH_TOKEN_BYTES).toString("base64url");
}

export async function verifyPassword(plaintext: string, hash: string): Promise<boolean> {
  try {
    return await verifyArgon2(hash, plaintext);
  } catch {
    return false;
  }
}

export async function findActiveAdminByEmail(
  email: string,
  client: MasterPrismaClient = masterPrisma,
): Promise<AdminUser | null> {
  const admin = await client.adminUser.findFirst({
    where: { email: email.toLowerCase(), active: true },
  });
  return admin ? decodeAdminMfa(admin, client) : null;
}

export interface CreateRefreshTokenInput {
  adminUserId: string;
  ttlDays: number;
  userAgent?: string;
  ipAddress?: string;
}

export async function createRefreshToken(
  input: CreateRefreshTokenInput,
  client: MasterPrismaClient = masterPrisma,
): Promise<{ plaintext: string; expiresAt: Date }> {
  const plaintext = generateRefreshToken();
  const tokenHash = hashRefreshToken(plaintext);
  const expiresAt = new Date(Date.now() + input.ttlDays * 24 * 60 * 60 * 1000);

  await client.refreshToken.create({
    data: {
      tokenHash,
      adminUserId: input.adminUserId,
      expiresAt,
      ...(input.userAgent ? { userAgent: input.userAgent } : {}),
      ...(input.ipAddress ? { ipAddress: input.ipAddress } : {}),
    },
  });

  return { plaintext, expiresAt };
}

export async function findValidRefreshToken(
  plaintext: string,
  client: MasterPrismaClient = masterPrisma,
): Promise<{ adminUser: AdminUser; tokenId: string } | null> {
  const tokenHash = hashRefreshToken(plaintext);
  const token = await client.refreshToken.findUnique({
    where: { tokenHash },
    include: { adminUser: true },
  });
  if (!token) return null;
  if (token.revokedAt !== null) return null;
  if (token.expiresAt < new Date()) return null;
  if (!token.adminUser.active) return null;
  return { adminUser: token.adminUser, tokenId: token.id };
}

export async function revokeRefreshToken(
  tokenId: string,
  client: MasterPrismaClient = masterPrisma,
): Promise<void> {
  await client.refreshToken.update({
    where: { id: tokenId },
    data: { revokedAt: new Date() },
  });
}

export async function revokeRefreshTokenByPlaintext(
  plaintext: string,
  client: MasterPrismaClient = masterPrisma,
): Promise<void> {
  const tokenHash = hashRefreshToken(plaintext);
  await client.refreshToken.updateMany({
    where: { tokenHash, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
