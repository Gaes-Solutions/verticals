import type { FastifyRequest } from "fastify";

/**
 * Server-side scope for branch operations and seller-owned customer records.
 * Owners are tenant-wide. Managers can operate across their assigned branches;
 * sellers additionally see only their own customers, quotes and orders.
 */
export interface RetailAccessScope {
  userId: string;
  owner: boolean;
  manager: boolean;
  sellerOnly: boolean;
  branchIds: string[];
}

export async function getRetailAccessScope(req: FastifyRequest): Promise<RetailAccessScope> {
  const userId = req.principal.userId;
  if (req.principal.isOwner) {
    return { userId, owner: true, manager: false, sellerOnly: false, branchIds: [] };
  }

  const assignments = await req.tenantPrisma.usuarioSucursal.findMany({
    where: { usuarioId: userId },
    select: { sucursalId: true },
  });
  const roleCodes = req.principal.roleCodes;
  const manager = roleCodes.includes("gerente");
  return {
    userId,
    owner: false,
    manager,
    sellerOnly: roleCodes.includes("vendedor") && !manager,
    branchIds: assignments.map((assignment) => assignment.sucursalId),
  };
}

export function canUseBranches(scope: RetailAccessScope, branchIds: readonly string[]): boolean {
  return scope.owner || branchIds.every((branchId) => scope.branchIds.includes(branchId));
}

export async function userHasScopedBranch(
  req: FastifyRequest,
  scope: RetailAccessScope,
  userId: string,
): Promise<boolean> {
  if (scope.owner) return true;
  if (scope.branchIds.length === 0) return false;
  return Boolean(
    await req.tenantPrisma.usuarioSucursal.findFirst({
      where: { usuarioId: userId, sucursalId: { in: scope.branchIds } },
      select: { usuarioId: true },
    }),
  );
}

/** Add branch and, for sellers, record-owner filters without losing UI filters. */
export function scopedRetailWhere(
  scope: RetailAccessScope,
  filters: Record<string, unknown>,
  options: {
    branch?: boolean;
    branchField?: string;
    seller?: boolean;
    branchRelation?: string;
    sellerField?: string;
  } = {},
): Record<string, unknown> {
  if (scope.owner) return filters;
  const clauses: Record<string, unknown>[] = [filters];
  if (options.branch !== false) {
    const relation = options.branchRelation;
    const branchFilter = { [options.branchField ?? "sucursalId"]: { in: scope.branchIds } };
    clauses.push(relation ? { [relation]: branchFilter } : branchFilter);
  }
  if (options.seller !== false && scope.sellerOnly) {
    clauses.push({ [options.sellerField ?? "vendedorId"]: scope.userId });
  }
  return { AND: clauses };
}

export function scopedB2cClientWhere(
  scope: RetailAccessScope,
  filters: Record<string, unknown>,
): Record<string, unknown> {
  if (scope.owner) return filters;
  if (scope.sellerOnly) {
    return {
      AND: [
        filters,
        { vendedorAsignadoId: scope.userId },
        { vendedorAsignado: { sucursales: { some: { sucursalId: { in: scope.branchIds } } } } },
      ],
    };
  }
  const branchSales = { ventas: { some: { sucursalId: { in: scope.branchIds } } } };
  if (!scope.manager) {
    return {
      AND: [
        filters,
        {
          OR: [
            { isDefault: true },
            { vendedorAsignado: { sucursales: { some: { sucursalId: { in: scope.branchIds } } } } },
            branchSales,
          ],
        },
      ],
    };
  }
  return {
    AND: [
      filters,
      {
        OR: [
          { isDefault: true },
          branchSales,
          { vendedorAsignado: { sucursales: { some: { sucursalId: { in: scope.branchIds } } } } },
        ],
      },
    ],
  };
}

export function scopedB2bClientWhere(
  scope: RetailAccessScope,
  filters: Record<string, unknown>,
): Record<string, unknown> {
  if (scope.owner) return filters;
  if (scope.manager) {
    return {
      AND: [
        filters,
        {
          OR: [
            { ventas: { some: { sucursalId: { in: scope.branchIds } } } },
            {
              vendedoresAsignados: {
                some: {
                  usuario: { sucursales: { some: { sucursalId: { in: scope.branchIds } } } },
                },
              },
            },
          ],
        },
      ],
    };
  }
  if (!scope.sellerOnly) {
    return {
      AND: [
        filters,
        {
          OR: [
            { ventas: { some: { sucursalId: { in: scope.branchIds } } } },
            {
              vendedoresAsignados: {
                some: {
                  usuario: { sucursales: { some: { sucursalId: { in: scope.branchIds } } } },
                  AND: [{ OR: [{ vigenteHasta: null }, { vigenteHasta: { gt: new Date() } }] }],
                },
              },
            },
          ],
        },
      ],
    };
  }
  return {
    AND: [
      filters,
      {
        vendedoresAsignados: {
          some: {
            usuarioId: scope.userId,
            usuario: { sucursales: { some: { sucursalId: { in: scope.branchIds } } } },
            OR: [{ vigenteHasta: null }, { vigenteHasta: { gt: new Date() } }],
          },
        },
      },
    ],
  };
}

