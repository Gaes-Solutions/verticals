import { PERMISSIONS } from "@gaespos/permissions";
import type { FastifyPluginAsync } from "fastify";
import { stripUndefined } from "../../../lib/strip-undefined.js";
import { getRetailAccessScope, scopedRetailWhere } from "../retail-access-scope.js";
import { sucursalCreateSchema, sucursalIdParamSchema, sucursalUpdateSchema } from "./schemas.js";

const sucursalesRoutes: FastifyPluginAsync = async (app) => {
  app.get("/", async (req) => {
    req.requirePerm(PERMISSIONS.SUCURSALES_LEER);
    const scope = await getRetailAccessScope(req);
    const items = await req.tenantPrisma.sucursal.findMany({
      where: scope.owner ? {} : { id: { in: scope.branchIds } },
      orderBy: [{ isDefault: "desc" }, { codigo: "asc" }],
    });
    return items;
  });

  // Minimal branch choices for inventory and purchasing, without configuration data.
  app.get("/opciones", async (req) => {
    req.requireAnyPerm([
      PERMISSIONS.SUCURSALES_LEER,
      PERMISSIONS.INVENTARIO_LEER,
      PERMISSIONS.COMPRAS_OC_LEER,
    ]);
    const scope = await getRetailAccessScope(req);
    return req.tenantPrisma.sucursal.findMany({
      where: {
        isActive: true,
        archivedAt: null,
        ...(scope.owner ? {} : { id: { in: scope.branchIds } }),
      },
      select: { id: true, codigo: true, nombre: true, isDefault: true },
      orderBy: [{ isDefault: "desc" }, { codigo: "asc" }],
    });
  });

  app.get("/:id", async (req, reply) => {
    req.requirePerm(PERMISSIONS.SUCURSALES_LEER);
    const params = sucursalIdParamSchema.parse(req.params);
    const scope = await getRetailAccessScope(req);
    const item = await req.tenantPrisma.sucursal.findFirst({
      where: scopedRetailWhere(scope, { id: params.id }, { branchField: "id", seller: false }),
    });
    if (!item) {
      return reply.code(404).send({
        statusCode: 404,
        error: "Not Found",
        message: "Sucursal no encontrada",
      });
    }
    return item;
  });

  app.post("/", async (req, reply) => {
    req.requirePerm(PERMISSIONS.SUCURSALES_CREAR);
    const body = sucursalCreateSchema.parse(req.body);
    const created = await req.tenantPrisma.sucursal.create({
      data: stripUndefined(body) as Parameters<typeof req.tenantPrisma.sucursal.create>[0]["data"],
    });
    return reply.code(201).send(created);
  });

  app.patch("/:id", async (req, reply) => {
    req.requirePerm(PERMISSIONS.SUCURSALES_ACTUALIZAR);
    const params = sucursalIdParamSchema.parse(req.params);
    const body = sucursalUpdateSchema.parse(req.body);
    const scope = await getRetailAccessScope(req);
    if (!(await req.tenantPrisma.sucursal.findFirst({ where: scopedRetailWhere(scope, { id: params.id }, { branchField: "id", seller: false }) }))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Sucursal no encontrada" });
    }
    const updated = await req.tenantPrisma.sucursal.update({
      where: { id: params.id },
      data: stripUndefined(body) as Parameters<typeof req.tenantPrisma.sucursal.update>[0]["data"],
    });
    return updated;
  });

  app.delete("/:id", async (req) => {
    req.requirePerm(PERMISSIONS.SUCURSALES_ARCHIVAR);
    const params = sucursalIdParamSchema.parse(req.params);
    const archived = await req.tenantPrisma.sucursal.update({
      where: { id: params.id },
      data: { isActive: false, archivedAt: new Date() },
    });
    return archived;
  });
};

export default sucursalesRoutes;
