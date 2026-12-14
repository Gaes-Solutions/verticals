import {
  aplicarPlantillasATenant,
  disconnectAllTenantClients,
  getTenantClient,
  masterPrisma,
  plantillasParaVertical,
} from "@gaespos/db";

const CONFIRMATION = "SYNC-ALL-TENANT-PRESET-ROLES";
const args = process.argv.slice(2).filter((arg) => arg !== "--");
const apply = args.includes("--apply");
const dryRun = args.includes("--dry-run") || !apply;
const confirmation = args.find((arg) => arg.startsWith("--confirm="))?.slice(10);

function validateArgs(): void {
  const valid = args.every((arg) => ["--apply", "--dry-run"].includes(arg) || arg.startsWith("--confirm="));
  if (!valid || (apply && dryRun) || (!apply && confirmation)) {
    throw new Error("Usa --dry-run o --apply con confirmación explícita.");
  }
  if (apply && confirmation !== CONFIRMATION) {
    throw new Error(`Para aplicar, agrega --confirm=${CONFIRMATION}`);
  }
}

async function main(): Promise<void> {
  validateArgs();
  const tenants = await masterPrisma.tenant.findMany({
    where: { status: { not: "cancelled" } },
    select: { slug: true, vertical: true },
    orderBy: { slug: "asc" },
  });
  let changed = 0;
  let unchanged = 0;
  let create = 0;
  let deactivate = 0;
  let conflicts = 0;
  const createCodes: string[] = [];
  const changeCodes: string[] = [];
  const deactivateCodes: string[] = [];
  const conflictCodes: string[] = [];

  for (const tenant of tenants) {
    const templates = await plantillasParaVertical(tenant.vertical);
    if (templates.length === 0) {
      throw new Error(`No hay plantillas activas para un tenant; se aborta el sync sin modificar roles.`);
    }
    const db = getTenantClient(tenant.slug);
    const templateCodes = new Set(templates.map((template) => template.codigo));
    const existingPresets = await db.rol.findMany({
      where: { isPreset: true },
      select: { codigo: true, isActive: true },
    });
    const stalePresets = existingPresets.filter((role) => role.isActive && !templateCodes.has(role.codigo));
    deactivate += stalePresets.length;
    deactivateCodes.push(...stalePresets.map((role) => `${tenant.vertical ?? "sin-vertical"}:${role.codigo}`));
    for (const template of templates) {
      const current = await db.rol.findUnique({ where: { codigo: template.codigo } });
      if (!current) {
        create++;
        createCodes.push(`${tenant.vertical ?? "sin-vertical"}:${template.codigo}`);
        continue;
      }
      if (!current.isPreset) {
        conflicts++;
        conflictCodes.push(`${tenant.vertical ?? "sin-vertical"}:${template.codigo}`);
        continue;
      }
      const same =
        current.isPreset &&
        current.nombre === template.nombre &&
        current.descripcion === template.descripcion &&
        JSON.stringify(current.permisos) === JSON.stringify(template.permisos) &&
        current.isActive;
      if (same) unchanged++;
      else {
        changed++;
        changeCodes.push(`${tenant.vertical ?? "sin-vertical"}:${template.codigo}`);
      }
    }
  }

  console.info(`[preset roles] tenants=${tenants.length} create=${create} change=${changed} deactivate=${deactivate} unchanged=${unchanged} conflicts=${conflicts}`);
  if (createCodes.length) console.info(`[preset roles] create codes: ${createCodes.join(", ")}`);
  if (changeCodes.length) console.info(`[preset roles] change codes: ${changeCodes.join(", ")}`);
  if (deactivateCodes.length) console.info(`[preset roles] deactivate codes: ${deactivateCodes.join(", ")}`);
  if (conflictCodes.length) console.info(`[preset roles] conflict codes: ${conflictCodes.join(", ")}`);
  if (dryRun) {
    console.info("[preset roles] dry-run; no se modificó ningún tenant.");
    return;
  }
  if (conflicts > 0) {
    throw new Error("Se encontraron códigos de plantilla ocupados por roles personalizados; no se aplicó ningún cambio.");
  }

  let applied = 0;
  for (const tenant of tenants) {
    await aplicarPlantillasATenant(tenant.slug, tenant.vertical);
    applied++;
  }
  console.info(`[preset roles] applied=${applied}; revisa que cada tenant haya completado el sync.`);
}

main()
  .catch((error: unknown) => {
    console.error("[preset roles] sync fallido:", error instanceof Error ? error.message : "error desconocido");
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectAllTenantClients();
    await masterPrisma.$disconnect();
  });
