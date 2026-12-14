import { PERMISSIONS } from "@gaespos/permissions";
import type { FastifyPluginAsync } from "fastify";
import { stripUndefined } from "../../../lib/strip-undefined.js";
import { getRetailAccessScope, scopedRetailWhere } from "../retail-access-scope.js";
import {
  cajaCreateSchema,
  cajaIdParamSchema,
  cajaListQuerySchema,
  cajaUpdateSchema,
} from "./schemas.js";

const cajasRoutes: FastifyPluginAsync = async (app) => {
  app.get("/", async (req) => {
    req.requirePerm(PERMISSIONS.CAJAS_LEER);
    const query = cajaListQuerySchema.parse(req.query);
    const scope = await getRetailAccessScope(req);
    const items = await req.tenantPrisma.caja.findMany({
      where: scopedRetailWhere(scope, query.sucursalId ? { sucursalId: query.sucursalId } : {}),
      include: { sucursal: { select: { id: true, codigo: true, nombre: true } } },
      orderBy: [{ sucursalId: "asc" }, { codigo: "asc" }],
    });
    return items;
  });

  app.get("/:id", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CAJAS_LEER);
    const params = cajaIdParamSchema.parse(req.params);
    const scope = await getRetailAccessScope(req);
    const item = await req.tenantPrisma.caja.findFirst({
      where: scopedRetailWhere(scope, { id: params.id }),
      include: { sucursal: { select: { id: true, codigo: true, nombre: true } } },
    });
    if (!item) {
      return reply.code(404).send({
        statusCode: 404,
        error: "Not Found",
        message: "Caja no encontrada",
      });
    }
    return item;
  });

  app.post("/", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CAJAS_CREAR);
    const body = cajaCreateSchema.parse(req.body);
    const scope = await getRetailAccessScope(req);
    const sucursal = await req.tenantPrisma.sucursal.findFirst({
      where: scopedRetailWhere(scope, { id: body.sucursalId }, { branchField: "id", seller: false }),
    });
    if (!sucursal) {
      return reply.code(scope.owner ? 404 : 403).send({
        statusCode: scope.owner ? 404 : 403,
        error: scope.owner ? "Not Found" : "Forbidden",
        message: scope.owner ? `Sucursal "${body.sucursalId}" no encontrada` : "No tienes acceso a esta sucursal",
      });
    }
    const created = await req.tenantPrisma.caja.create({
      data: stripUndefined(body) as Parameters<typeof req.tenantPrisma.caja.create>[0]["data"],
    });
    return reply.code(201).send(created);
  });

  app.patch("/:id", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CAJAS_ACTUALIZAR);
    const params = cajaIdParamSchema.parse(req.params);
    const body = cajaUpdateSchema.parse(req.body);
    const scope = await getRetailAccessScope(req);
    const existing = await req.tenantPrisma.caja.findFirst({ where: scopedRetailWhere(scope, { id: params.id }) });
    if (!existing) return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Caja no encontrada" });
    if (body.sucursalId && !(await req.tenantPrisma.sucursal.findFirst({ where: scopedRetailWhere(scope, { id: body.sucursalId }, { branchField: "id", seller: false }) }))) {
      return reply.code(403).send({ statusCode: 403, error: "Forbidden", message: "No tienes acceso a esta sucursal" });
    }
    const updated = await req.tenantPrisma.caja.update({
      where: { id: params.id },
      data: stripUndefined(body) as Parameters<typeof req.tenantPrisma.caja.update>[0]["data"],
    });
    return updated;
  });

  app.delete("/:id", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CAJAS_ARCHIVAR);
    const params = cajaIdParamSchema.parse(req.params);
    const scope = await getRetailAccessScope(req);
    if (!(await req.tenantPrisma.caja.findFirst({ where: scopedRetailWhere(scope, { id: params.id }) }))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Caja no encontrada" });
    }
    const archived = await req.tenantPrisma.caja.update({
      where: { id: params.id },
      data: { isActive: false },
    });
    return archived;
  });
};

export default cajasRoutes;
