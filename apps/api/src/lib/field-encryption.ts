import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const PREFIX = "enc:v1:";
const ALGORITHM = "aes-256-gcm" as const;

export interface SecretKeyring {
  activeKeyId: string;
  keys: Record<string, Buffer>;
}

export class FieldEncryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FieldEncryptionError";
  }
}

/** Reads a keyring from env. Values are base64url-encoded, exactly 32 bytes. */
export function loadSecretKeyring(env: NodeJS.ProcessEnv = process.env): SecretKeyring {
  const raw = env.APP_DATA_ENCRYPTION_KEYS;
  const activeKeyId = env.APP_DATA_ENCRYPTION_ACTIVE_KEY_ID;
  if (!raw || !activeKeyId) {
    throw new FieldEncryptionError(
      "APP_DATA_ENCRYPTION_KEYS y APP_DATA_ENCRYPTION_ACTIVE_KEY_ID son obligatorios",
    );
  }
  let encoded: Record<string, unknown>;
  try {
    encoded = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new FieldEncryptionError(
      "APP_DATA_ENCRYPTION_KEYS debe ser un objeto JSON de key-id a clave base64url",
    );
  }
  const keys: Record<string, Buffer> = {};
  for (const [id, value] of Object.entries(encoded)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || typeof value !== "string") {
      throw new FieldEncryptionError("Keyring inválido: IDs simples y claves base64url requeridos");
    }
    const key = Buffer.from(value, "base64url");
    if (key.length !== 32 || key.toString("base64url") !== value) {
      throw new FieldEncryptionError(
        `La clave ${id} debe codificar exactamente 32 bytes en base64url`,
      );
    }
    keys[id] = key;
  }
  if (!keys[activeKeyId])
    throw new FieldEncryptionError("La clave activa no existe en APP_DATA_ENCRYPTION_KEYS");
  return { activeKeyId, keys };
}

function requireKeyring(): SecretKeyring {
  return loadSecretKeyring();
}

export function isEncryptedSecret(value: string): boolean {
  return value.startsWith(PREFIX);
}

function looksLikeDamagedCiphertext(value: string): boolean {
  if (value.startsWith("enc:")) return true;
  const parts = value.split(":");
  if (parts.length !== 4) return false;
  const [keyId, nonce, tag, ciphertext] = parts;
  return Boolean(
    keyId &&
      /^[A-Za-z0-9_-]{1,32}$/.test(keyId) &&
      nonce &&
      /^[A-Za-z0-9_-]{16}$/.test(nonce) &&
      tag &&
      /^[A-Za-z0-9_-]{22}$/.test(tag) &&
      ciphertext &&
      /^[A-Za-z0-9_-]+$/.test(ciphertext),
  );
}

/** AES-256-GCM with random 96-bit nonce and caller-provided authenticated context. */
export function encryptSecret(plaintext: string, context: string): string {
  const ring = requireKeyring();
  const nonce = randomBytes(12);
  const key = ring.keys[ring.activeKeyId];
  if (!key) throw new FieldEncryptionError("No se dispone de la llave activa");
  const cipher = createCipheriv(ALGORITHM, key, nonce);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${ring.activeKeyId}:${nonce.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

/** Legacy plaintext is returned for migration; ciphertext errors always fail closed. */
export function decryptSecret(stored: string, context: string): string {
  if (!isEncryptedSecret(stored)) {
    if (looksLikeDamagedCiphertext(stored)) {
      throw new FieldEncryptionError("Formato cifrado con marcador ausente o versión desconocida");
    }
    if (
      process.env.NODE_ENV === "production" ||
      process.env.APP_DATA_ENCRYPTION_LEGACY_MODE === "strict"
    ) {
      throw new FieldEncryptionError("Secreto legacy en claro rechazado por el modo estricto");
    }
    return stored;
  }
  const [, , keyId, nonceEncoded, tagEncoded, ciphertextEncoded, ...extra] = stored.split(":");
  if (extra.length || !keyId || !nonceEncoded || !tagEncoded || ciphertextEncoded === undefined) {
    throw new FieldEncryptionError("Formato de secreto cifrado inválido");
  }
  const ring = requireKeyring();
  const key = ring.keys[keyId];
  if (!key) throw new FieldEncryptionError(`No se dispone de la clave de cifrado ${keyId}`);
  const nonce = Buffer.from(nonceEncoded, "base64url");
  const tag = Buffer.from(tagEncoded, "base64url");
  const ciphertext = Buffer.from(ciphertextEncoded, "base64url");
  if (nonce.length !== 12 || tag.length !== 16)
    throw new FieldEncryptionError("Secreto cifrado malformado");
  try {
    const decipher = createDecipheriv(ALGORITHM, key, nonce);
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new FieldEncryptionError("No fue posible autenticar el secreto cifrado");
  }
}

export function shouldReencryptSecret(stored: string): boolean {
  if (!isEncryptedSecret(stored)) return true;
  const ring = requireKeyring();
  const keyId = stored.split(":")[2];
  return keyId !== ring.activeKeyId;
}

export type SecretMigrationStatus = "legacy" | "rotated" | "current";

/** Prepares one field for one-off migration; legacy data is encrypted without being decrypted. */
export function prepareSecretMigration(
  stored: string,
  context: string,
): { status: SecretMigrationStatus; replacement: string | null } {
  if (!isEncryptedSecret(stored)) {
    if (looksLikeDamagedCiphertext(stored)) {
      throw new FieldEncryptionError("Formato cifrado con marcador ausente o versión desconocida");
    }
    return { status: "legacy", replacement: encryptSecret(stored, context) };
  }
  const plaintext = decryptSecret(stored, context);
  if (!shouldReencryptSecret(stored)) return { status: "current", replacement: null };
  return { status: "rotated", replacement: encryptSecret(plaintext, context) };
}
