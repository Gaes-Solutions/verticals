import { PERMISSIONS } from "@gaespos/permissions";
import { hash as argon2Hash } from "@node-rs/argon2";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { stripUndefined } from "../../../lib/strip-undefined.js";
import type { FastifyRequest } from "fastify";
import {
  getRetailAccessScope,
  scopedB2bClientWhere,
  userHasScopedBranch,
} from "../retail-access-scope.js";
import {
  type ClienteB2bListQuery,
  clienteB2bCreateSchema,
  clienteB2bIdParamSchema,
  clienteB2bListQuerySchema,
  clienteB2bUpdateSchema,
  contactoCreateSchema,
  creditoCreateSchema,
  direccionB2bCreateSchema,
  listaPrecioAsignacionSchema,
  vendedorAsignacionSchema,
} from "./schemas.js";

function buildB2bWhere(q: ClienteB2bListQuery, mode?: "cashier" | "counter"): Record<string, unknown> {
  const where: Record<string, unknown> = {};
  if (!mode) {
    if (q.industria) where.industria = q.industria;
    if (q.nivelMayoreoId) where.nivelMayoreoId = q.nivelMayoreoId;
    if (q.condicionesPago) where.condicionesPago = q.condicionesPago;
    if (q.isActive !== undefined) where.isActive = q.isActive;
  }
  if (q.q) {
    const visibleSearch: Record<string, unknown>[] = [
      { razonSocial: { contains: q.q, mode: "insensitive" } },
      { nombreComercial: { contains: q.q, mode: "insensitive" } },
      { rfc: { contains: q.q.toUpperCase() } },
    ];
    if (!mode || mode === "cashier") visibleSearch.push({ telefonoPrincipal: { contains: q.q } });
    if (!mode) visibleSearch.push(
      { emailPrincipal: { contains: q.q, mode: "insensitive" } },
      { contactos: { some: { nombre: { contains: q.q, mode: "insensitive" } } } },
    );
    where.OR = visibleSearch;
  }
  return where;
}

const clientesB2bRoutes: FastifyPluginAsync = async (app) => {
  function projectRestrictedClient(client: Record<string, any>, req: FastifyRequest) {
    if (req.principal.roleCodes.includes("contador_interno")) {
      const { id, razonSocial, nombreComercial, rfc, regimenFiscalSat, usoCfdiDefault, codigoPostalFiscal, formatoFacturaPreferido } = client;
      return { id, razonSocial, nombreComercial, rfc, regimenFiscalSat, usoCfdiDefault, codigoPostalFiscal, formatoFacturaPreferido };
    }
    const { id, razonSocial, nombreComercial, rfc, telefonoPrincipal } = client;
    return { id, razonSocial, nombreComercial, rfc, telefonoPrincipal };
  }

  async function clienteVisible(req: FastifyRequest, id: string) {
    const scope = await getRetailAccessScope(req);
    return req.tenantPrisma.clienteB2b.findFirst({ where: scopedB2bClientWhere(scope, { id }) });
  }

  app.get("/", async (req) => {
    req.requirePerm(PERMISSIONS.CLIENTES_LEER);
    const q = clienteB2bListQuerySchema.parse(req.query);
    const scope = await getRetailAccessScope(req);
    const restricted = !scope.owner && !scope.manager && !scope.sellerOnly;
    const mode = restricted
      ? req.principal.roleCodes.includes("contador_interno") ? "counter" : "cashier"
      : undefined;
    const where = scopedB2bClientWhere(scope, buildB2bWhere(q, mode));
    const [total, items] = await Promise.all([
      req.tenantPrisma.clienteB2b.count({ where }),
      req.tenantPrisma.clienteB2b.findMany({
        where,
        include: {
          nivelMayoreo: { select: { id: true, codigo: true, nombre: true } },
          _count: { select: { contactos: true, direcciones: true, ventas: true } },
        },
        orderBy: { razonSocial: "asc" },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
    ]);
    return {
      items: restricted ? items.map((item) => projectRestrictedClient(item, req)) : items,
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  });

  app.get("/:id", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_LEER);
    const { id } = clienteB2bIdParamSchema.parse(req.params);
    const scope = await getRetailAccessScope(req);
    const item = await req.tenantPrisma.clienteB2b.findFirst({
      where: scopedB2bClientWhere(scope, { id }),
      include: {
        nivelMayoreo: true,
        contactos: { where: { isActive: true } },
        direcciones: true,
        creditos: { orderBy: { vigenteDesde: "desc" } },
        listasPrecio: { include: { lista: { select: { id: true, codigo: true, nombre: true } } } },
        vendedoresAsignados: {
          ...(scope.sellerOnly ? { where: { usuarioId: scope.userId } } : {}),
          include: { usuario: { select: { id: true, nombre: true, apellidos: true } } },
        },
      },
    });
    if (!item) {
      return reply
        .code(404)
        .send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    if (!scope.owner && !scope.manager && !scope.sellerOnly) return projectRestrictedClient(item, req);
    if (scope.sellerOnly) {
      const { id, razonSocial, nombreComercial, rfc, regimenFiscalSat, usoCfdiDefault, codigoPostalFiscal, emailPrincipal, telefonoPrincipal, nivelMayoreo, contactos, direcciones, listasPrecio, vendedoresAsignados } = item;
      return { id, razonSocial, nombreComercial, rfc, regimenFiscalSat, usoCfdiDefault, codigoPostalFiscal, emailPrincipal, telefonoPrincipal, nivelMayoreo, contactos, direcciones, listasPrecio, vendedoresAsignados };
    }
    return item;
  });

  app.post("/", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_CREAR);
    const body = clienteB2bCreateSchema.parse(req.body);
    const scope = await getRetailAccessScope(req);
    if (body.nivelMayoreoId) {
      const nivel = await req.tenantPrisma.nivelPrecioMayoreo.findUnique({
        where: { id: body.nivelMayoreoId },
      });
      if (!nivel) {
        return reply.code(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `nivelMayoreoId "${body.nivelMayoreoId}" no existe`,
        });
      }
    }
    if (body.listaPrecioPrincipalCodigo) {
      const lista = await req.tenantPrisma.listaPrecio.findUnique({
        where: { codigo: body.listaPrecioPrincipalCodigo },
      });
      if (!lista) {
        return reply.code(404).send({
          statusCode: 404,
          error: "Not Found",
          message: `Lista de precios "${body.listaPrecioPrincipalCodigo}" no existe`,
        });
      }
    }
    const created = await req.tenantPrisma.clienteB2b.create({
      data: {
        ...stripUndefined(body),
        ...(!scope.owner
          ? { vendedoresAsignados: { create: { usuarioId: scope.userId, tipo: "principal" } } }
          : {}),
      } as Parameters<
        typeof req.tenantPrisma.clienteB2b.create
      >[0]["data"],
    });
    return reply.code(201).send(created);
  });

  app.patch("/:id", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_ACTUALIZAR);
    const { id } = clienteB2bIdParamSchema.parse(req.params);
    const body = clienteB2bUpdateSchema.parse(req.body);
    if (!(await clienteVisible(req, id))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    return req.tenantPrisma.clienteB2b.update({
      where: { id },
      data: stripUndefined(body) as Parameters<
        typeof req.tenantPrisma.clienteB2b.update
      >[0]["data"],
    });
  });

  app.delete("/:id", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_ACTUALIZAR);
    const { id } = clienteB2bIdParamSchema.parse(req.params);
    if (!(await clienteVisible(req, id))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    return req.tenantPrisma.clienteB2b.update({
      where: { id },
      data: { isActive: false, archivedAt: new Date() },
    });
  });

  // ===== CONTACTOS =====
  app.post("/:id/contactos", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_ACTUALIZAR);
    const { id } = clienteB2bIdParamSchema.parse(req.params);
    if (!(await clienteVisible(req, id))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    const body = contactoCreateSchema.parse(req.body);
    const created = await req.tenantPrisma.clienteB2bContacto.create({
      data: { ...stripUndefined(body), clienteB2bId: id } as Parameters<
        typeof req.tenantPrisma.clienteB2bContacto.create
      >[0]["data"],
    });
    return reply.code(201).send(created);
  });

  // ===== DIRECCIONES =====
  app.post("/:id/direcciones", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_ACTUALIZAR);
    const { id } = clienteB2bIdParamSchema.parse(req.params);
    if (!(await clienteVisible(req, id))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    const body = direccionB2bCreateSchema.parse(req.body);
    if (body.isDefaultEnvio) {
      await req.tenantPrisma.clienteB2bDireccion.updateMany({
        where: { clienteB2bId: id, isDefaultEnvio: true },
        data: { isDefaultEnvio: false },
      });
    }
    const created = await req.tenantPrisma.clienteB2bDireccion.create({
      data: { ...stripUndefined(body), clienteB2bId: id } as Parameters<
        typeof req.tenantPrisma.clienteB2bDireccion.create
      >[0]["data"],
    });
    return reply.code(201).send(created);
  });

  // ===== CRÉDITOS =====
  app.post("/:id/credito", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_FIADO_GESTIONAR);
    const { id } = clienteB2bIdParamSchema.parse(req.params);
    if (!(await clienteVisible(req, id))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    const body = creditoCreateSchema.parse(req.body);
    await req.tenantPrisma.clienteB2bCredito.updateMany({
      where: { clienteB2bId: id, isActive: true },
      data: { isActive: false, vigenteHasta: new Date() },
    });
    const created = await req.tenantPrisma.clienteB2bCredito.create({
      data: {
        clienteB2bId: id,
        lineaAutorizada: body.lineaAutorizada,
        diasCredito: body.diasCredito,
        ...(body.tasaInteresMoraPct !== undefined
          ? { tasaInteresMoraPct: body.tasaInteresMoraPct }
          : {}),
        permiteFacturasVencidas: body.permiteFacturasVencidas,
        ...(body.garantiaDocumentada ? { garantiaDocumentada: body.garantiaDocumentada } : {}),
        ...(body.vigenteDesde ? { vigenteDesde: new Date(body.vigenteDesde) } : {}),
        ...(body.vigenteHasta ? { vigenteHasta: new Date(body.vigenteHasta) } : {}),
        aprobadoPorId: req.principal.userId,
        ...(body.notasAutorizacion ? { notasAutorizacion: body.notasAutorizacion } : {}),
      },
    });
    return reply.code(201).send(created);
  });

  // ===== LISTAS DE PRECIO =====
  app.post("/:id/listas-precio", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_ACTUALIZAR);
    const { id } = clienteB2bIdParamSchema.parse(req.params);
    if (!(await clienteVisible(req, id))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    const body = listaPrecioAsignacionSchema.parse(req.body);
    const lista = await req.tenantPrisma.listaPrecio.findUnique({
      where: { codigo: body.listaPrecioCodigo },
    });
    if (!lista) {
      return reply.code(404).send({
        statusCode: 404,
        error: "Not Found",
        message: `Lista de precios "${body.listaPrecioCodigo}" no existe`,
      });
    }
    const created = await req.tenantPrisma.clienteB2bListaPrecio.upsert({
      where: { clienteB2bId_listaPrecioId: { clienteB2bId: id, listaPrecioId: lista.id } },
      create: {
        clienteB2bId: id,
        listaPrecioId: lista.id,
        prioridad: body.prioridad,
        ...(body.vigenteDesde ? { vigenteDesde: new Date(body.vigenteDesde) } : {}),
        ...(body.vigenteHasta ? { vigenteHasta: new Date(body.vigenteHasta) } : {}),
      },
      update: {
        prioridad: body.prioridad,
        ...(body.vigenteDesde ? { vigenteDesde: new Date(body.vigenteDesde) } : {}),
        ...(body.vigenteHasta ? { vigenteHasta: new Date(body.vigenteHasta) } : {}),
      },
    });
    return reply.code(201).send(created);
  });

  // ===== VENDEDORES ASIGNADOS =====
  app.post("/:id/vendedores", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_ACTUALIZAR);
    const { id } = clienteB2bIdParamSchema.parse(req.params);
    const body = vendedorAsignacionSchema.parse(req.body);
    const scope = await getRetailAccessScope(req);
    if (!(await clienteVisible(req, id))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    if (scope.sellerOnly && body.usuarioId !== scope.userId) {
      return reply.code(403).send({ statusCode: 403, error: "Forbidden", message: "Solo puedes asignarte como vendedor" });
    }
    if (!scope.owner && !scope.manager && body.usuarioId !== scope.userId) {
      return reply.code(403).send({ statusCode: 403, error: "Forbidden", message: "Solo puedes asignarte como vendedor" });
    }
    if (
      scope.manager &&
      !(await userHasScopedBranch(req, scope, body.usuarioId))
    ) {
      return reply.code(403).send({ statusCode: 403, error: "Forbidden", message: "El vendedor no pertenece a tus sucursales" });
    }
    const usuario = await req.tenantPrisma.usuario.findUnique({ where: { id: body.usuarioId } });
    if (!usuario) {
      return reply.code(404).send({
        statusCode: 404,
        error: "Not Found",
        message: `Usuario "${body.usuarioId}" no existe`,
      });
    }
    const created = await req.tenantPrisma.clienteB2bVendedorAsignado.upsert({
      where: {
        clienteB2bId_usuarioId_tipo: {
          clienteB2bId: id,
          usuarioId: body.usuarioId,
          tipo: body.tipo,
        },
      },
      create: {
        clienteB2bId: id,
        usuarioId: body.usuarioId,
        tipo: body.tipo,
        ...(body.comisionPctOverride !== undefined
          ? { comisionPctOverride: body.comisionPctOverride }
          : {}),
        ...(body.vigenteHasta ? { vigenteHasta: new Date(body.vigenteHasta) } : {}),
      },
      update: {
        ...(body.comisionPctOverride !== undefined
          ? { comisionPctOverride: body.comisionPctOverride }
          : {}),
        ...(body.vigenteHasta ? { vigenteHasta: new Date(body.vigenteHasta) } : {}),
      },
    });
    return reply.code(201).send(created);
  });

  // --- Usuarios del portal B2B (el tenant invita; sin self-signup) ---
  const usuarioB2bCreateSchema = z.object({
    nombre: z.string().min(2).max(120),
    email: z.string().email().toLowerCase(),
    password: z.string().min(8).max(120),
    rol: z.enum(["admin", "comprador"]).default("comprador"),
  });

  const usuarioB2bUpdateSchema = z.object({
    rol: z.enum(["admin", "comprador"]).optional(),
    isActive: z.boolean().optional(),
    password: z.string().min(8).max(120).optional(),
  });

  app.get("/:id/usuarios", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_ACTUALIZAR);
    const { id } = clienteB2bIdParamSchema.parse(req.params);
    if (!(await clienteVisible(req, id))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    return req.tenantPrisma.clienteB2bUsuario.findMany({
      where: { clienteB2bId: id },
      select: {
        id: true,
        nombre: true,
        email: true,
        rol: true,
        isActive: true,
        lastLoginAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: "asc" },
    });
  });

  app.post("/:id/usuarios", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_ACTUALIZAR);
    const { id } = clienteB2bIdParamSchema.parse(req.params);
    if (!(await clienteVisible(req, id))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    const body = usuarioB2bCreateSchema.parse(req.body);
    const cliente = await req.tenantPrisma.clienteB2b.findUnique({ where: { id } });
    if (!cliente) {
      return reply
        .code(404)
        .send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    const existente = await req.tenantPrisma.clienteB2bUsuario.findUnique({
      where: { email: body.email },
    });
    if (existente) {
      return reply.code(409).send({
        statusCode: 409,
        error: "Conflict",
        message: "Ya existe un usuario del portal con ese correo",
      });
    }
    const usuario = await req.tenantPrisma.clienteB2bUsuario.create({
      data: {
        clienteB2bId: id,
        nombre: body.nombre,
        email: body.email,
        passwordHash: await argon2Hash(body.password),
        rol: body.rol,
      },
      select: { id: true, nombre: true, email: true, rol: true, isActive: true },
    });
    return reply.code(201).send(usuario);
  });

  app.patch("/:id/usuarios/:usuarioId", async (req, reply) => {
    req.requirePerm(PERMISSIONS.CLIENTES_ACTUALIZAR);
    const { id, usuarioId } = z
      .object({ id: z.string().min(1), usuarioId: z.string().min(1) })
      .parse(req.params);
    const body = usuarioB2bUpdateSchema.parse(req.body);
    if (!(await clienteVisible(req, id))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Cliente B2B no encontrado" });
    }
    const usuario = await req.tenantPrisma.clienteB2bUsuario.findUnique({
      where: { id: usuarioId },
    });
    if (!usuario || usuario.clienteB2bId !== id) {
      return reply
        .code(404)
        .send({ statusCode: 404, error: "Not Found", message: "Usuario no encontrado" });
    }
    return req.tenantPrisma.clienteB2bUsuario.update({
      where: { id: usuarioId },
      data: {
        ...(body.rol ? { rol: body.rol } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
        ...(body.password ? { passwordHash: await argon2Hash(body.password) } : {}),
      },
      select: { id: true, nombre: true, email: true, rol: true, isActive: true },
    });
  });
};

export default clientesB2bRoutes;
