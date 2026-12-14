import { masterPrisma, rolePlantillaSpecs, seedRolePlantillas } from "@gaespos/db";

const CONFIRMATION = "SEED-ROLE-TEMPLATES";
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
  let create = 0;
  let change = 0;
  let unchanged = 0;
  for (const spec of rolePlantillaSpecs()) {
    const current = await masterPrisma.rolePlantilla.findUnique({
      where: { vertical_codigo: { vertical: spec.vertical, codigo: spec.codigo } },
    });
    if (!current) {
      create++;
      continue;
    }
    const same =
      current.activo &&
      current.nombre === spec.nombre &&
      current.descripcion === spec.descripcion &&
      JSON.stringify(current.permisos) === JSON.stringify(spec.permisos);
    if (same) unchanged++;
    else change++;
  }

  console.info(`[role templates] create=${create} change=${change} unchanged=${unchanged}`);
  if (dryRun) {
    console.info("[role templates] dry-run; no se modificó master ni los tenants.");
    return;
  }
  const result = await seedRolePlantillas();
  console.info(`[role templates] applied: created=${result.creadas} updated=${result.actualizadas}; tenants unchanged.`);
}

main()
  .catch((error: unknown) => {
    console.error("[role templates] seed fallido:", error instanceof Error ? error.message : "error desconocido");
    process.exitCode = 1;
  })
  .finally(async () => {
    await masterPrisma.$disconnect();
  });
