import { afterEach, describe, expect, it } from "vitest";
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  loadSecretKeyring,
  prepareSecretMigration,
  shouldReencryptSecret,
} from "../src/lib/field-encryption.js";

const oldKeys = process.env.APP_DATA_ENCRYPTION_KEYS;
const oldActive = process.env.APP_DATA_ENCRYPTION_ACTIVE_KEY_ID;
const oldLegacyMode = process.env.APP_DATA_ENCRYPTION_LEGACY_MODE;
const key1 = Buffer.alloc(32, 1).toString("base64url");
const key2 = Buffer.alloc(32, 2).toString("base64url");

afterEach(() => {
  if (oldKeys === undefined) Reflect.deleteProperty(process.env, "APP_DATA_ENCRYPTION_KEYS");
  else process.env.APP_DATA_ENCRYPTION_KEYS = oldKeys;
  if (oldActive === undefined)
    Reflect.deleteProperty(process.env, "APP_DATA_ENCRYPTION_ACTIVE_KEY_ID");
  else process.env.APP_DATA_ENCRYPTION_ACTIVE_KEY_ID = oldActive;
  if (oldLegacyMode === undefined)
    Reflect.deleteProperty(process.env, "APP_DATA_ENCRYPTION_LEGACY_MODE");
  else process.env.APP_DATA_ENCRYPTION_LEGACY_MODE = oldLegacyMode;
});

function setRing(keys: Record<string, string>, active: string): void {
  process.env.APP_DATA_ENCRYPTION_KEYS = JSON.stringify(keys);
  process.env.APP_DATA_ENCRYPTION_ACTIVE_KEY_ID = active;
  process.env.APP_DATA_ENCRYPTION_LEGACY_MODE = "allow";
}

describe("cifrado de secretos recuperables", () => {
  it("cifra con AES-GCM, autentica el contexto y no revela el valor", () => {
    setRing({ k1: key1 }, "k1");
    const encrypted = encryptSecret("TOTP-SECRET-EXAMPLE", "tenant:user-1:mfa");
    expect(isEncryptedSecret(encrypted)).toBe(true);
    expect(encrypted).not.toContain("TOTP-SECRET-EXAMPLE");
    expect(decryptSecret(encrypted, "tenant:user-1:mfa")).toBe("TOTP-SECRET-EXAMPLE");
    expect(() => decryptSecret(encrypted, "tenant:user-2:mfa")).toThrow();
  });

  it("permite leer un valor legacy y señala que debe re-cifrarse", () => {
    setRing({ k1: key1 }, "k1");
    expect(decryptSecret("legacy-plaintext-secret", "ctx")).toBe("legacy-plaintext-secret");
    expect(shouldReencryptSecret("legacy-plaintext-secret")).toBe(true);
  });

  it("mantiene llaves anteriores para descifrar y re-cifra con la activa", () => {
    setRing({ old: key1, current: key2 }, "old");
    const previous = encryptSecret("provider-key", "tenant:recarga:key");
    setRing({ old: key1, current: key2 }, "current");
    expect(decryptSecret(previous, "tenant:recarga:key")).toBe("provider-key");
    expect(shouldReencryptSecret(previous)).toBe(true);
    const rotated = encryptSecret(
      decryptSecret(previous, "tenant:recarga:key"),
      "tenant:recarga:key",
    );
    expect(rotated.split(":")[2]).toBe("current");
  });

  it("rechaza keyring incompleto, claves cortas y ciphertext sin su clave", () => {
    expect(() => loadSecretKeyring({})).toThrow();
    expect(() =>
      loadSecretKeyring({
        APP_DATA_ENCRYPTION_KEYS: '{"k":"AA"}',
        APP_DATA_ENCRYPTION_ACTIVE_KEY_ID: "k",
      }),
    ).toThrow();
    setRing({ k1: key1 }, "k1");
    const encrypted = encryptSecret("x", "ctx");
    setRing({ other: key2 }, "other");
    expect(() => decryptSecret(encrypted, "ctx")).toThrow();
  });

  it("prepara migración de campos legacy y valida los ciphertext existentes", () => {
    setRing({ k1: key1 }, "k1");
    const legacy = prepareSecretMigration("old-provider-key", "tenant:recarga:key");
    expect(legacy.status).toBe("legacy");
    const replacement = legacy.replacement;
    if (!replacement) throw new Error("Migración legacy no produjo ciphertext");
    expect(replacement).toMatch(/^enc:v1:/);
    expect(decryptSecret(replacement, "tenant:recarga:key")).toBe("old-provider-key");
    expect(prepareSecretMigration(replacement, "tenant:recarga:key")).toEqual({
      status: "current",
      replacement: null,
    });
    expect(() => prepareSecretMigration(replacement, "other-context")).toThrow();
  });

  it("rechaza ciphertext cuyo prefijo se perdió en consumidores y migrador", () => {
    setRing({ k1: key1 }, "k1");
    const encrypted = encryptSecret("secret", "ctx");
    const markerless = encrypted.slice("enc:v1:".length);
    expect(() => decryptSecret(markerless, "ctx")).toThrow(/marcador ausente/);
    expect(() => prepareSecretMigration(markerless, "ctx")).toThrow(/marcador ausente/);
    expect(() => decryptSecret("enc:v2:unknown", "ctx")).toThrow(/marcador ausente/);
  });

  it("modo estricto rechaza plaintext legacy en consumidores", () => {
    setRing({ k1: key1 }, "k1");
    process.env.APP_DATA_ENCRYPTION_LEGACY_MODE = "strict";
    expect(() => decryptSecret("legacy-secret", "ctx")).toThrow(/modo estricto/);
  });
});
