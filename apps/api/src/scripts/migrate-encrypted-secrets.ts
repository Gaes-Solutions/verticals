import { disconnectAllTenantClients, getTenantClient, masterPrisma } from "@gaespos/db";
import { loadSecretKeyring, prepareSecretMigration } from "../lib/field-encryption.js";

const APPLY_CONFIRMATION = "MIGRATE-ALL-RECOVERABLE-SECRETS";
const args = process.argv.slice(2).filter((arg) => arg !== "--");
const apply = args.includes("--apply");
const dryRun = args.includes("--dry-run") || !apply;
const confirmation = args.find((arg) => arg.startsWith("--confirm="))?.slice(10);

type Category =
  | "master.admin.mfa"
  | "master.partner.mfa"
  | "tenant.usuario.mfa"
  | "tenant.recargas.apiKey"
  | "tenant.recargas.webhookSecret";
type Counts = {
  scanned: number;
  legacy: number;
  rotated: number;
  current: number;
  migrated: number;
  conflicts: number;
  remainingLegacy: number;
};

const report = Object.fromEntries(
  [
    "master.admin.mfa",
    "master.partner.mfa",
    "tenant.usuario.mfa",
    "tenant.recargas.apiKey",
    "tenant.recargas.webhookSecret",
  ].map((category) => [
    category,
    {
      scanned: 0,
      legacy: 0,
      rotated: 0,
      current: 0,
      migrated: 0,
      conflicts: 0,
      remainingLegacy: 0,
    },
  ]),
) as Record<Category, Counts>;

function addStatus(category: Category, status: "legacy" | "rotated" | "current"): void {
  report[category].scanned += 1;
  report[category][status] += 1;
}

async function migrateField(
  category: Category,
  value: string | null,
  context: string,
  write: (oldValue: string, replacement: string) => Promise<number>,
): Promise<void> {
  if (value === null) return;
  const prepared = prepareSecretMigration(value, context);
  addStatus(category, prepared.status);
  if (!apply || prepared.replacement === null) return;
  const changed = await write(value, prepared.replacement);
  if (changed === 1) report[category].migrated += 1;
  else report[category].conflicts += 1;
}

function validateArguments(): void {
  const validArgs = args.every(
    (arg) => ["--apply", "--dry-run"].includes(arg) || arg.startsWith("--confirm="),
  );
  if (!validArgs || (apply && dryRun) || (!apply && confirmation)) {
    throw new Error("Argumentos inválidos; usa --dry-run o --apply con confirmación explícita");
  }
  if (apply && confirmation !== APPLY_CONFIRMATION) {
    throw new Error(`Para aplicar, agrega --confirm=${APPLY_CONFIRMATION}`);
  }
}

async function migrateMasterAdmins(): Promise<void> {
  const admins = await masterPrisma.adminUser.findMany({
    where: { mfaSecret: { not: null } },
    select: { id: true, mfaSecret: true },
  });
  for (const admin of admins) {
    await migrateField(
      "master.admin.mfa",
      admin.mfaSecret,
      `master:adminUser:${admin.id}:mfaSecret`,
      async (oldValue, replacement) =>
        (
          await masterPrisma.adminUser.updateMany({
            where: { id: admin.id, mfaSecret: oldValue },
            data: { mfaSecret: replacement },
          })
        ).count,
    );
  }
}

async function migrateMasterPartners(): Promise<void> {
  const partners = await masterPrisma.partner.findMany({
    where: { mfaSecret: { not: null } },
    select: { id: true, mfaSecret: true },
  });
  for (const partner of partners) {
    await migrateField(
      "master.partner.mfa",
      partner.mfaSecret,
      `master:partner:${partner.id}:mfaSecret`,
      async (oldValue, replacement) =>
        (
          await masterPrisma.partner.updateMany({
            where: { id: partner.id, mfaSecret: oldValue },
            data: { mfaSecret: replacement },
          })
        ).count,
    );
  }
}

async function migrateTenant(tenantSlug: string): Promise<void> {
  const client = getTenantClient(tenantSlug);
  const users = await client.usuario.findMany({
    where: { mfaSecret: { not: null } },
    select: { id: true, mfaSecret: true },
  });
  for (const user of users) {
    await migrateField(
      "tenant.usuario.mfa",
      user.mfaSecret,
      `tenant:${tenantSlug}:usuario:${user.id}:mfaSecret`,
      async (oldValue, replacement) =>
        (
          await client.usuario.updateMany({
            where: { id: user.id, mfaSecret: oldValue },
            data: { mfaSecret: replacement },
          })
        ).count,
    );
  }

  const configs = await client.recargaProveedorConfig.findMany({
    where: { OR: [{ apiKeyEncrypted: { not: null } }, { webhookSecretEncrypted: { not: null } }] },
    select: {
      id: true,
      proveedorCodigo: true,
      apiKeyEncrypted: true,
      webhookSecretEncrypted: true,
    },
  });
  for (const config of configs) {
    await migrateField(
      "tenant.recargas.apiKey",
      config.apiKeyEncrypted,
      `tenant:${tenantSlug}:recargaProveedorConfig:${config.proveedorCodigo}:apiKey`,
      async (oldValue, replacement) =>
        (
          await client.recargaProveedorConfig.updateMany({
            where: { id: config.id, apiKeyEncrypted: oldValue },
            data: { apiKeyEncrypted: replacement },
          })
        ).count,
    );
    await migrateField(
      "tenant.recargas.webhookSecret",
      config.webhookSecretEncrypted,
      `tenant:${tenantSlug}:recargaProveedorConfig:${config.proveedorCodigo}:webhookSecret`,
      async (oldValue, replacement) =>
        (
          await client.recargaProveedorConfig.updateMany({
            where: { id: config.id, webhookSecretEncrypted: oldValue },
            data: { webhookSecretEncrypted: replacement },
          })
        ).count,
    );
  }
}

async function verifyTenant(tenantSlug: string): Promise<void> {
  const client = getTenantClient(tenantSlug);
  const users = await client.usuario.findMany({
    where: { mfaSecret: { not: null } },
    select: { mfaSecret: true },
  });
  const configs = await client.recargaProveedorConfig.findMany({
    where: { OR: [{ apiKeyEncrypted: { not: null } }, { webhookSecretEncrypted: { not: null } }] },
    select: { apiKeyEncrypted: true, webhookSecretEncrypted: true },
  });
  report["tenant.usuario.mfa"].remainingLegacy += users.filter(
    (row) => row.mfaSecret !== null && !row.mfaSecret.startsWith("enc:v1:"),
  ).length;
  report["tenant.recargas.apiKey"].remainingLegacy += configs.filter(
    (row) => row.apiKeyEncrypted !== null && !row.apiKeyEncrypted.startsWith("enc:v1:"),
  ).length;
  report["tenant.recargas.webhookSecret"].remainingLegacy += configs.filter(
    (row) =>
      row.webhookSecretEncrypted !== null && !row.webhookSecretEncrypted.startsWith("enc:v1:"),
  ).length;
}

async function verifyAll(tenants: Array<{ slug: string }>): Promise<void> {
  const admins = await masterPrisma.adminUser.findMany({
    where: { mfaSecret: { not: null } },
    select: { mfaSecret: true },
  });
  report["master.admin.mfa"].remainingLegacy = admins.filter(
    (row) => row.mfaSecret !== null && !row.mfaSecret.startsWith("enc:v1:"),
  ).length;
  const partners = await masterPrisma.partner.findMany({
    where: { mfaSecret: { not: null } },
    select: { mfaSecret: true },
  });
  report["master.partner.mfa"].remainingLegacy = partners.filter(
    (row) => row.mfaSecret !== null && !row.mfaSecret.startsWith("enc:v1:"),
  ).length;
  for (const tenant of tenants) await verifyTenant(tenant.slug);
}

async function run(): Promise<void> {
  validateArguments();
  loadSecretKeyring();
  await migrateMasterAdmins();
  await migrateMasterPartners();
  const tenants = await masterPrisma.tenant.findMany({ select: { slug: true } });
  for (const tenant of tenants) await migrateTenant(tenant.slug);

  if (apply) {
    await verifyAll(tenants);
  } else {
    for (const counts of Object.values(report)) counts.remainingLegacy = counts.legacy;
  }

  console.log(
    JSON.stringify(
      { mode: apply ? "apply" : "dry-run", tenantsScanned: tenants.length, report },
      null,
      2,
    ),
  );
  const conflicts = Object.values(report).reduce(
    (sum, counts) => sum + counts.conflicts + counts.remainingLegacy,
    0,
  );
  if (conflicts > 0) process.exitCode = 2;
}

try {
  await run();
} catch {
  // Do not print database error objects: Prisma diagnostics can include row values.
  console.error("Migración de secretos abortada; no se imprimieron valores sensibles.");
  console.error(JSON.stringify({ mode: apply ? "apply" : "dry-run", report }, null, 2));
  process.exitCode = 1;
} finally {
  await disconnectAllTenantClients();
  await masterPrisma.$disconnect();
}
