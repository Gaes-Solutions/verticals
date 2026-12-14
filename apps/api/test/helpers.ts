import {
  createTenant,
  disconnectAllTenantClients,
  getTenantClient,
  masterPrisma,
} from "@gaespos/db";
import { hash as argon2Hash } from "@node-rs/argon2";
import type { FastifyInstance } from "fastify";
import { authenticator } from "otplib";
import { Client } from "pg";
import { buildApp } from "../src/app.js";
import type { Config } from "../src/config.js";

export const TEST_ADMIN_EMAIL = "admin@gaessoft.local";
export const TEST_ADMIN_PASSWORD = "ChangeMe!2026";
// Secret TOTP fijo para tests: todos los archivos lo fijan idéntico sobre el
// admin sembrado, así el login MFA es determinístico aunque corran en paralelo.
export const TEST_ADMIN_MFA_SECRET = "JBSWY3DPEHPK3PXP";

export const TEST_TENANT_PREFIX = "test-";

export function makeTestConfig(overrides: Partial<Config> = {}): Config {
  const baseUrl = process.env.DATABASE_URL_MASTER;
  if (!baseUrl) {
    throw new Error("DATABASE_URL_MASTER must be set for tests");
  }
  return {
    NODE_ENV: "test",
    APP_DATA_ENCRYPTION_LEGACY_MODE: "allow",
    HOST: "127.0.0.1",
    PORT: 0,
    LOG_LEVEL: "fatal",
    DATABASE_URL_MASTER: baseUrl,
    DATABASE_URL_TENANT: process.env.DATABASE_URL_TENANT ?? baseUrl,
    REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6380",
    JWT_SECRET: "test-jwt-secret-must-be-at-least-32-chars-long",
    JWT_REFRESH_SECRET: "test-refresh-secret-must-be-at-least-32-chars-long",
    COOKIE_SECRET: "test-cookie-secret-must-be-at-least-32-chars-long",
    ACCESS_TOKEN_TTL_MIN: 15,
    REFRESH_TOKEN_TTL_DAYS: 30,
    CORS_ORIGIN: "http://localhost:5173",
    RATE_LIMIT_MAX: 100000,
    STOREFRONT_READ_RATE_LIMIT_MAX: 100000,
    RATE_LIMIT_WINDOW: "1 minute",
    TRUST_PROXY_HOPS: 1,
    TRUST_PROXY_PEERS: "",
    BILLING_SCHEDULER_ENABLED: false,
    BILLING_RUN_INTERVAL_MIN: 15,
    FLOWS_SCHEDULER_ENABLED: false,
    FLOWS_RUN_INTERVAL_MIN: 360,
    RECORDATORIOS_SCHEDULER_ENABLED: false,
    RECORDATORIOS_RUN_INTERVAL_MIN: 60,
    INCIDENT_AUDITOR_ENABLED: false,
    INCIDENT_AUDITOR_INTERVAL_MIN: 5,
    INCIDENT_ALERT_COOLDOWN_MIN: 30,
    PUBLIC_BASE_URL: "http://localhost:3000",
    WEB_ADMIN_URL: "https://app.angaes.com",
    ...overrides,
  };
}

export async function buildTestApp(
  overrides: Partial<Config> = {},
  opts: Parameters<typeof buildApp>[1] = {},
): Promise<FastifyInstance> {
  const config = makeTestConfig(overrides);
  const app = await buildApp(config, opts);
  await app.ready();
  return app;
}

export interface LoggedInAdmin {
  accessToken: string;
  refreshCookie: string;
  userId: string;
}

export async function loginAdmin(
  app: FastifyInstance,
  email: string = TEST_ADMIN_EMAIL,
  password: string = TEST_ADMIN_PASSWORD,
): Promise<LoggedInAdmin> {
  // El admin se autentica con password + TOTP. Fijamos un secret conocido y ya
  // verificado para que el login sea de un paso (password → verify) en tests.
  await masterPrisma.adminUser.update({
    where: { email },
    data: { mfaSecret: TEST_ADMIN_MFA_SECRET, mfaVerifiedAt: new Date(), mfaLastStep: null },
  });

  const login = await app.inject({
    method: "POST",
    url: "/auth/login",
    payload: { email, password },
  });
  if (login.statusCode !== 200) {
    throw new Error(`login failed: ${login.statusCode} ${login.body}`);
  }
  const mfaToken = (login.json() as { mfaToken: string }).mfaToken;

  const res = await app.inject({
    method: "POST",
    url: "/auth/mfa/verify",
    headers: { authorization: `Bearer ${mfaToken}` },
    payload: { code: authenticator.generate(TEST_ADMIN_MFA_SECRET) },
  });
  if (res.statusCode !== 200) {
    throw new Error(`mfa verify failed: ${res.statusCode} ${res.body}`);
  }
  const body = res.json() as { accessToken: string; user: { id: string } };
  const setCookie = res.headers["set-cookie"];
  const cookieStr = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (!cookieStr) throw new Error("login: missing set-cookie");
  const refreshCookie = cookieStr.split(";")[0];
  if (!refreshCookie) throw new Error("login: malformed cookie");
  return { accessToken: body.accessToken, refreshCookie, userId: body.user.id };
}

export async function cleanupTestTenants(): Promise<void> {
  const tenants = await masterPrisma.tenant.findMany({
    where: { slug: { startsWith: TEST_TENANT_PREFIX } },
  });
  if (tenants.length === 0) return;

  const baseUrl = process.env.DATABASE_URL_MASTER;
  if (!baseUrl) throw new Error("DATABASE_URL_MASTER not set");

  const pg = new Client({ connectionString: baseUrl });
  await pg.connect();
  try {
    for (const t of tenants) {
      await pg.query(`DROP SCHEMA IF EXISTS "${t.schemaName}" CASCADE`);
    }
  } finally {
    await pg.end();
  }

  await masterPrisma.tenant.deleteMany({
    where: { slug: { startsWith: TEST_TENANT_PREFIX } },
  });
}

export async function cleanupTestRefreshTokens(): Promise<void> {
  const admin = await masterPrisma.adminUser.findUnique({
    where: { email: TEST_ADMIN_EMAIL },
  });
  if (!admin) return;
  await masterPrisma.refreshToken.deleteMany({ where: { adminUserId: admin.id } });
}

export async function disconnectTenantPool(): Promise<void> {
  await disconnectAllTenantClients();
}

export interface CreatedTestTenant {
  slug: string;
  name: string;
}

export async function createTestTenant(
  slug: string,
  name = `Test ${slug}`,
  planCode = "free",
): Promise<CreatedTestTenant> {
  if (!slug.startsWith(TEST_TENANT_PREFIX)) {
    throw new Error(`Test tenant slug must start with "${TEST_TENANT_PREFIX}"`);
  }
  await createTenant({ slug, name, planCode });
  return { slug, name };
}

export interface CreatedTenantUser {
  id: string;
  email: string;
  password: string;
}

export async function createTenantUser(
  tenantSlug: string,
  opts: { email: string; password: string; rolCodigo: string; nombre?: string },
): Promise<CreatedTenantUser> {
  const client = getTenantClient(tenantSlug);
  const rol = await client.rol.findUnique({ where: { codigo: opts.rolCodigo } });
  if (!rol) {
    throw new Error(`Rol "${opts.rolCodigo}" no encontrado en tenant "${tenantSlug}"`);
  }
  const passwordHash = await argon2Hash(opts.password);
  const usuario = await client.usuario.create({
    data: {
      email: opts.email,
      passwordHash,
      nombre: opts.nombre ?? "Test",
      tipoUsuario: "empleado",
      roles: { create: [{ rolId: rol.id }] },
    },
  });
  // Los endpoints tenant operativos requieren asignación explícita de sucursal.
  // Las pruebas parten del comportamiento habitual del flujo de alta: empleado
  // nuevo en la sucursal principal; los casos cross-sucursal pueden cambiarlo.
  if (opts.rolCodigo !== "dueno") {
    const sucursalDefault = await client.sucursal.findFirst({
      where: { isDefault: true },
      select: { id: true },
    });
    if (sucursalDefault) {
      await client.usuarioSucursal.create({
        data: { usuarioId: usuario.id, sucursalId: sucursalDefault.id, isPrimary: true },
      });
    }
  }
  // El login real ya no pide el negocio: lo resuelve por el correo contra este
  // índice. Un usuario de prueba que no esté aquí no podría entrar.
  const tenant = await masterPrisma.tenant.findUnique({
    where: { slug: tenantSlug },
    select: { id: true },
  });
  if (tenant) {
    const correo = opts.email.trim().toLowerCase();
    await masterPrisma.usuarioDirectorio.upsert({
      where: { email_tenantId: { email: correo, tenantId: tenant.id } },
      create: { email: correo, tenantId: tenant.id, usuarioId: usuario.id, activo: true },
      update: { usuarioId: usuario.id, activo: true },
    });
  }
  return { id: usuario.id, email: opts.email, password: opts.password };
}

export interface LoggedInTenantUser {
  accessToken: string;
  userId: string;
  permissions: string[];
}

export async function loginTenantUser(
  app: FastifyInstance,
  tenantSlug: string,
  email: string,
  password: string,
): Promise<LoggedInTenantUser> {
  const res = await app.inject({
    method: "POST",
    url: "/auth/tenant/login",
    payload: { tenantSlug, email, password },
  });
  if (res.statusCode !== 200) {
    throw new Error(`tenant login failed: ${res.statusCode} ${res.body}`);
  }
  const body = res.json() as {
    accessToken: string;
    user: { id: string; permissions: string[] };
  };
  return {
    accessToken: body.accessToken,
    userId: body.user.id,
    permissions: body.user.permissions,
  };
}

/**
 * Borra el marcador de replay TOTP (`mfaLastStep`) de un usuario de tenant.
 * El endurecimiento de seguridad rechaza un código ya consumido, así que un test
 * que enrola y verifica dentro del mismo paso de 30s necesita limpiarlo. Úsalo
 * solo donde el objetivo NO sea probar la protección de replay.
 */
export async function resetTenantMfaStep(tenantSlug: string, email: string): Promise<void> {
  const client = getTenantClient(tenantSlug);
  await client.usuario.updateMany({ where: { email }, data: { mfaLastStep: null } });
}

/** Igual que `resetTenantMfaStep`, para el admin de la plataforma. */
export async function resetAdminMfaStep(email: string = TEST_ADMIN_EMAIL): Promise<void> {
  await masterPrisma.adminUser.updateMany({ where: { email }, data: { mfaLastStep: null } });
}

/** Igual que `resetTenantMfaStep`, para un partner del portal contable. */
export async function resetPartnerMfaStep(codigo: string): Promise<void> {
  await masterPrisma.partner.updateMany({ where: { codigo }, data: { mfaLastStep: null } });
}
