import { randomUUID } from "node:crypto";
import { PERMISSIONS, hasPermission } from "@gaespos/permissions";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  getRetailAccessScope,
  scopedB2bClientWhere,
  scopedB2cClientWhere,
  scopedRetailWhere,
} from "../retail-access-scope.js";
import { z } from "zod";
import { LISTA_MAYOREO_CODIGO, precioMayoreoDisponible } from "../listas-precios/mayoreo.js";
import {
  cancelarIntentoVenta,
  consultarIntentoVenta,
  crearVentaConIntento,
} from "./attempt-service.js";
import {
  type VentaListQuery,
  ventaCancelarSchema,
  ventaCobrarSchema,
  ventaCreateSchema,
  ventaIdParamSchema,
  ventaListQuerySchema,
  ventaPreviewSchema,
} from "./schemas.js";
import { VentaError, cancelarVenta, cobrarVenta, previewVenta } from "./service.js";

function buildVentaWhere(q: VentaListQuery): Record<string, unknown> {
  const where: Record<string, unknown> = {};
  if (q.sucursalId) where.sucursalId = q.sucursalId;
  if (q.cajaId) where.cajaId = q.cajaId;
  if (q.usuarioId) where.usuarioId = q.usuarioId;
  if (q.clienteId) where.clienteId = q.clienteId;
  if (q.estado) where.estado = q.estado;
  if (q.canal) where.canal = q.canal;
  if (q.folio) where.folio = { contains: q.folio, mode: "insensitive" };
  if (q.desde || q.hasta) {
    where.createdAt = {
      ...(q.desde ? { gte: new Date(q.desde) } : {}),
      ...(q.hasta ? { lte: new Date(q.hasta) } : {}),
    };
  }
  return where;
}

const ventasRoutes: FastifyPluginAsync = async (app) => {
  async function clienteVisibleParaVenta(
    req: FastifyRequest,
    scope: Awaited<ReturnType<typeof getRetailAccessScope>>,
    clienteId?: string,
    clienteB2bId?: string,
  ): Promise<boolean> {
    if (clienteId) {
      const where = scope.sellerOnly
        ? {
            OR: [
              { id: clienteId, isDefault: true },
              scopedB2cClientWhere(scope, { id: clienteId }),
            ],
          }
        : scopedB2cClientWhere(scope, { id: clienteId });
      if (!(await req.tenantPrisma.cliente.findFirst({ where }))) return false;
    }
    if (clienteB2bId && !(await req.tenantPrisma.clienteB2b.findFirst({
      where: scopedB2bClientWhere(scope, { id: clienteB2bId }),
    }))) return false;
    return true;
  }

  app.post("/intentos/preparar", async (req) => {
    req.requirePerm(PERMISSIONS.VENTAS_CREAR);
    return { idempotencyKey: randomUUID() };
  });
  app.post("/intentos/:key/cancelar", async (req, reply) => {
    req.requirePerm(PERMISSIONS.VENTAS_CREAR);
    const { key } = z.object({ key: z.string().uuid() }).parse(req.params);
    try {
      return await cancelarIntentoVenta(req.tenantPrisma, req.principal.userId, key);
    } catch (error) {
      if (error instanceof VentaError)
        return reply
          .code(error.statusCode)
          .send({ statusCode: error.statusCode, message: error.message, ...error.extra });
      throw error;
    }
  });
  app.get("/intentos/:key", async (req, reply) => {
    req.requirePerm(PERMISSIONS.VENTAS_CREAR);
    const { key } = z.object({ key: z.string().uuid() }).parse(req.params);
    try {
      return await consultarIntentoVenta(req.tenantPrisma, req.principal.userId, key);
    } catch (error) {
      if (error instanceof VentaError)
        return reply
          .code(error.statusCode)
          .send({ statusCode: error.statusCode, message: error.message, ...error.extra });
      throw error;
    }
  });

  // El POS ofrece "Precio de mayoreo" solo si el negocio ya cargó esos precios.
  app.get("/precio-mayoreo", async (req) => {
    req.requirePerm(PERMISSIONS.VENTAS_CREAR);
    return {
      disponible: await precioMayoreoDisponible(req.tenantPrisma),
      codigo: LISTA_MAYOREO_CODIGO,
    };
  });

  app.get("/", async (req) => {
    req.requirePerm(PERMISSIONS.VENTAS_LEER);
    const q = ventaListQuerySchema.parse(req.query);
    const scope = await getRetailAccessScope(req);
    const where = scopedRetailWhere(scope, buildVentaWhere(q), { sellerField: "usuarioId" });
    const [total, items] = await Promise.all([
      req.tenantPrisma.venta.count({ where }),
      req.tenantPrisma.venta.findMany({
        where,
        include: {
          sucursal: { select: { id: true, codigo: true, nombre: true } },
          caja: { select: { id: true, codigo: true } },
          usuario: { select: { id: true, nombre: true, email: true } },
          _count: { select: { lineas: true, pagos: true } },
        },
        orderBy: { createdAt: "desc" },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  });

  app.get("/:id", async (req, reply) => {
    req.requirePerm(PERMISSIONS.VENTAS_LEER);
    const { id } = ventaIdParamSchema.parse(req.params);
    const scope = await getRetailAccessScope(req);
    const venta = await req.tenantPrisma.venta.findFirst({
      where: scopedRetailWhere(scope, { id }, { sellerField: "usuarioId" }),
      include: {
        sucursal: { select: { id: true, codigo: true, nombre: true } },
        caja: { select: { id: true, codigo: true, nombre: true } },
        usuario: { select: { id: true, nombre: true, email: true } },
        canceladaPor: { select: { id: true, nombre: true } },
        lineas: { orderBy: { numero: "asc" } },
        pagos: { orderBy: { createdAt: "asc" } },
        promocionesAplicadas: {
          where: { revocadaAt: null },
          include: { promocion: { select: { nombre: true, tipo: true } } },
        },
      },
    });
    if (!venta) {
      return reply
        .code(404)
        .send({ statusCode: 404, error: "Not Found", message: "Venta no encontrada" });
    }
    return venta;
  });

  app.post("/", async (req, reply) => {
    req.requirePerm(PERMISSIONS.VENTAS_CREAR);
    const body = ventaCreateSchema.parse(req.body);
    const scope = await getRetailAccessScope(req);
    const branch = await req.tenantPrisma.sucursal.findFirst({
      where: scopedRetailWhere(scope, { id: body.sucursalId }, { branchField: "id", seller: false }),
      select: { id: true },
    });
    if (!branch) {
      return reply.code(403).send({ statusCode: 403, error: "Forbidden", message: "No tienes acceso a esta sucursal" });
    }
    if (!(await clienteVisibleParaVenta(req, scope, body.clienteId, body.clienteB2bId))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente no encontrado" });
    }
    const permiteDescuentoAlto = hasPermission(
      req.principal,
      PERMISSIONS.VENTAS_APLICAR_DESCUENTO_ALTO,
    );
    try {
      const result = await crearVentaConIntento(req.tenantPrisma, req.principal.userId, body, {
        permiteDescuentoAlto,
      });
      return reply.code(201).send(result);
    } catch (err) {
      if (err instanceof VentaError) {
        return reply.code(err.statusCode).send({
          statusCode: err.statusCode,
          error: err.statusCode >= 500 ? "Internal" : "Bad Request",
          message: err.message,
          ...(err.extra ?? {}),
        });
      }
      throw err;
    }
  });

  app.post("/preview", async (req, reply) => {
    req.requirePerm(PERMISSIONS.VENTAS_CREAR);
    const body = ventaPreviewSchema.parse(req.body);
    const scope = await getRetailAccessScope(req);
    const branch = await req.tenantPrisma.sucursal.findFirst({
      where: scopedRetailWhere(scope, { id: body.sucursalId }, { branchField: "id", seller: false }),
      select: { id: true },
    });
    if (!branch) {
      return reply.code(403).send({ statusCode: 403, error: "Forbidden", message: "No tienes acceso a esta sucursal" });
    }
    if (!(await clienteVisibleParaVenta(req, scope, body.clienteId, body.clienteB2bId))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente no encontrado" });
    }
    const permiteDescuentoAlto = hasPermission(
      req.principal,
      PERMISSIONS.VENTAS_APLICAR_DESCUENTO_ALTO,
    );
    try {
      return await previewVenta(req.tenantPrisma, req.principal.userId, body, {
        permiteDescuentoAlto,
      });
    } catch (err) {
      if (err instanceof VentaError) {
        return reply.code(err.statusCode).send({
          statusCode: err.statusCode,
          error: err.statusCode >= 500 ? "Internal" : "Bad Request",
          message: err.message,
          ...(err.extra ?? {}),
        });
      }
      throw err;
    }
  });

  app.post("/:id/cobrar", async (req, reply) => {
    req.requirePerm(PERMISSIONS.VENTAS_CREAR);
    const { id } = ventaIdParamSchema.parse(req.params);
    const body = ventaCobrarSchema.parse(req.body);
    const scope = await getRetailAccessScope(req);
    if (!(await req.tenantPrisma.venta.findFirst({ where: scopedRetailWhere(scope, { id }, { sellerField: "usuarioId" }) }))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Venta no encontrada" });
    }
    try {
      return await cobrarVenta(req.tenantPrisma, id, body);
    } catch (err) {
      if (err instanceof VentaError) {
        return reply.code(err.statusCode).send({
          statusCode: err.statusCode,
          error: err.statusCode >= 500 ? "Internal" : "Bad Request",
          message: err.message,
          ...(err.extra ?? {}),
        });
      }
      throw err;
    }
  });

  app.post("/:id/cancelar", async (req, reply) => {
    req.requirePerm(PERMISSIONS.VENTAS_CANCELAR);
    const { id } = ventaIdParamSchema.parse(req.params);
    const body = ventaCancelarSchema.parse(req.body);
    const scope = await getRetailAccessScope(req);
    if (!(await req.tenantPrisma.venta.findFirst({ where: scopedRetailWhere(scope, { id }, { sellerField: "usuarioId" }) }))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Venta no encontrada" });
    }
    try {
      await cancelarVenta(req.tenantPrisma, req.principal.userId, id, body.motivo);
      return reply.code(204).send();
    } catch (err) {
      if (err instanceof VentaError) {
        return reply.code(err.statusCode).send({
          statusCode: err.statusCode,
          error: err.statusCode >= 500 ? "Internal" : "Bad Request",
          message: err.message,
          ...(err.extra ?? {}),
        });
      }
      throw err;
    }
  });
};

export default ventasRoutes;
