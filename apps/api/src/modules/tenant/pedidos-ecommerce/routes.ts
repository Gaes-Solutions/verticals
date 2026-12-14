import type { EmailProvider } from "@gaespos/email";
import { PERMISSIONS } from "@gaespos/permissions";
import Decimal from "decimal.js";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { TIENDA_WEB_EMAIL } from "../../storefront/tienda-web.js";
import { CheckoutError, confirmarPagoPedido } from "../checkout/service.js";
import {
  MensajePedidoError,
  enviarMensajeEmpleado,
  listarMensajes,
  marcarHiloLeido,
} from "../mensajes-pedido/service.js";
import { notificarCliente, notificarUsuario } from "../notificaciones/service.js";
import { getRetailAccessScope, userHasScopedBranch, type RetailAccessScope } from "../retail-access-scope.js";
import {
  DEFAULT_ETIQUETAS,
  ESTADOS_PEDIDO,
  FLUJO_ENVIO,
  FLUJO_PICKUP,
  etiquetasDe,
  flujoDe,
  labelDe,
  mergeEtiquetas,
} from "./estados.js";

const idParam = z.object({ id: z.string().min(1) });
const listQuery = z.object({
  statusPedido: z.enum(ESTADOS_PEDIDO).optional(),
  asignadoAId: z.string().optional(),
  page: z
    .preprocess((v) => (typeof v === "string" ? Number(v) : v), z.number().int().min(1))
    .default(1),
  pageSize: z
    .preprocess((v) => (typeof v === "string" ? Number(v) : v), z.number().int().min(1).max(100))
    .default(50),
});

const transicionSchema = z.object({
  nuevoEstado: z.enum([
    "preparando",
    "listo_pickup",
    "enviado",
    "en_camino",
    "entregado",
    "recogido",
    "cancelado",
  ]),
  guiaTracking: z.string().optional(),
  paqueteria: z.enum(["fedex", "estafeta", "paquete_express", "huipix", "propio"]).optional(),
  motivo: z.string().optional(),
});

const asignarSchema = z.object({ usuarioId: z.string().min(1).nullable() });
const configSchema = z.object({
  etiquetasEstado: z.record(z.string(), z.string().max(40)),
});

const trackingQuery = z.object({ email: z.string().email() });

const ESTADO_TIMESTAMP: Record<string, string> = {
  enviado: "enviadoAt",
  entregado: "entregadoAt",
  recogido: "entregadoAt",
  cancelado: "canceladoAt",
};

function ecommerceOrderWhere(scope: RetailAccessScope, filters: Record<string, unknown> = {}) {
  if (scope.owner) return filters;
  // A seller with a custom e-commerce permission still remains limited to their own orders.
  if (scope.sellerOnly) return { AND: [filters, { asignadoAId: scope.userId }] };
  if (scope.branchIds.length === 0) return { AND: [filters, { id: "__no_branch_access__" }] };
  const branches = scope.branchIds;
  return {
    AND: [
      filters,
      {
        OR: [
          { sucursalPickupId: { in: branches } },
          { ventaGenerada: { sucursalId: { in: branches } } },
          {
            AND: [
              { sucursalPickupId: null },
              { ventaIdGenerada: null },
              { asignadoA: { sucursales: { some: { sucursalId: { in: branches } } } } },
            ],
          },
        ],
      },
    ],
  };
}

/** Aviso al comprador en estados clave. Best-effort: nunca rompe la transición. */
async function notificarTransicion(
  req: FastifyRequest,
  email: EmailProvider,
  pedido: {
    folioPublico: string;
    emailComprador: string;
    guiaTracking: string | null;
    paqueteria: string | null;
    sucursalPickupId: string | null;
  },
  nuevoEstado: string,
): Promise<void> {
  try {
    if (nuevoEstado === "enviado") {
      await email.enviarPlantilla({
        para: pedido.emailComprador,
        plantilla: "pedido_enviado",
        datos: {
          folioPublico: pedido.folioPublico,
          guiaTracking: pedido.guiaTracking ?? "",
          paqueteria: pedido.paqueteria ?? "",
          trackingUrl: "",
        },
      });
    } else if (nuevoEstado === "listo_pickup" && pedido.sucursalPickupId) {
      const sucursal = await req.tenantPrisma.sucursal.findUnique({
        where: { id: pedido.sucursalPickupId },
        select: { nombre: true },
      });
      await email.enviarPlantilla({
        para: pedido.emailComprador,
        plantilla: "pedido_listo_pickup",
        datos: {
          folioPublico: pedido.folioPublico,
          sucursal: sucursal?.nombre ?? "la sucursal",
          horario: "horario de la tienda",
        },
      });
    }
  } catch {
    // best-effort
  }
}

const pedidosEcommerceRoutes: FastifyPluginAsync = async (app) => {
  app.get("/", async (req) => {
    req.requirePerm(PERMISSIONS.ECOMMERCE_PEDIDOS_LEER);
    const q = listQuery.parse(req.query);
    const scope = await getRetailAccessScope(req);
    const where: Record<string, unknown> = {};
    if (q.statusPedido) where.statusPedido = q.statusPedido;
    if (q.asignadoAId) where.asignadoAId = q.asignadoAId;
    const [total, items, etiquetas] = await Promise.all([
      req.tenantPrisma.pedidoEcommerce.count({ where: ecommerceOrderWhere(scope, where) }),
      req.tenantPrisma.pedidoEcommerce.findMany({
        where: ecommerceOrderWhere(scope, where),
        include: {
          cliente: { select: { id: true, nombre: true } },
          asignadoA: { select: { id: true, nombre: true } },
        },
        orderBy: { createdAt: "desc" },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      etiquetasDe(req.tenantPrisma),
    ]);
    return {
      items: items.map((p) => ({ ...p, statusLabel: labelDe(etiquetas, p.statusPedido) })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  });

  // Config de etiquetas de estado (personalizable por tenant).
  // Fulfillment needs employee names, not access to user administration.
  app.get("/asignables", async (req) => {
    req.requirePerm(PERMISSIONS.ECOMMERCE_PEDIDOS_GESTIONAR);
    const scope = await getRetailAccessScope(req);
    return req.tenantPrisma.usuario.findMany({
      where: {
        isActive: true,
        email: { not: TIENDA_WEB_EMAIL },
        roles: { some: { rol: { codigo: { in: ["dueno", "gerente", "vendedor", "almacen"] } } } },
        ...(scope.owner ? {} : { sucursales: { some: { sucursalId: { in: scope.branchIds } } } }),
      },
      select: { id: true, nombre: true },
      orderBy: [{ nombre: "asc" }, { id: "asc" }],
    });
  });

  app.get("/config", async (req) => {
    req.requirePerm(PERMISSIONS.ECOMMERCE_PEDIDOS_LEER);
    const etiquetas = await etiquetasDe(req.tenantPrisma);
    return {
      etiquetas,
      defaults: DEFAULT_ETIQUETAS,
      estados: ESTADOS_PEDIDO,
      flujoPickup: FLUJO_PICKUP,
      flujoEnvio: FLUJO_ENVIO,
    };
  });

  app.put("/config", async (req) => {
    req.requirePerm(PERMISSIONS.ECOMMERCE_CONFIGURAR);
    const body = configSchema.parse(req.body);
    const etiquetasEstado = mergeEtiquetas(body.etiquetasEstado);
    await req.tenantPrisma.configEcommerce.upsert({
      where: { id: 1 },
      create: { id: 1, etiquetasEstado },
      update: { etiquetasEstado },
    });
    return { etiquetas: etiquetasEstado };
  });

  app.get("/:id", async (req, reply) => {
    req.requirePerm(PERMISSIONS.ECOMMERCE_PEDIDOS_LEER);
    const { id } = idParam.parse(req.params);
    const [pedido, etiquetas] = await Promise.all([
      (async () => {
        const scope = await getRetailAccessScope(req);
        return req.tenantPrisma.pedidoEcommerce.findFirst({
        where: ecommerceOrderWhere(scope, { id }),
        include: {
          eventos: { orderBy: { createdAt: "asc" } },
          ventaGenerada: { select: { id: true, folio: true, total: true } },
          cliente: { select: { id: true, nombre: true } },
          asignadoA: { select: { id: true, nombre: true } },
          envio: true,
          pickup: true,
        },
      });
      })(),
      etiquetasDe(req.tenantPrisma),
    ]);
    if (!pedido) {
      return reply
        .code(404)
        .send({ statusCode: 404, error: "Not Found", message: "Pedido no encontrado" });
    }
    return { ...pedido, statusLabel: labelDe(etiquetas, pedido.statusPedido) };
  });

  // Asignar (o desasignar) el pedido a un empleado que lo surte.
  app.patch("/:id/asignar", async (req, reply) => {
    req.requirePerm(PERMISSIONS.ECOMMERCE_PEDIDOS_GESTIONAR);
    const { id } = idParam.parse(req.params);
    const { usuarioId } = asignarSchema.parse(req.body);
    const scope = await getRetailAccessScope(req);
    const pedido = await req.tenantPrisma.pedidoEcommerce.findFirst({ where: ecommerceOrderWhere(scope, { id }) });
    if (!pedido) {
      return reply
        .code(404)
        .send({ statusCode: 404, error: "Not Found", message: "Pedido no encontrado" });
    }
    let nombre: string | null = null;
    if (usuarioId) {
      if (!scope.owner && !(await userHasScopedBranch(req, scope, usuarioId))) {
        return reply.code(422).send({ statusCode: 422, error: "Unprocessable", message: "Empleado fuera de tus sucursales" });
      }
      const u = await req.tenantPrisma.usuario.findUnique({
        where: { id: usuarioId },
        select: { nombre: true, isActive: true, email: true, roles: { select: { rol: { select: { codigo: true } } } } },
      });
      if (!u || !u.isActive || u.email === TIENDA_WEB_EMAIL || !u.roles.some((assignment) => ["dueno", "gerente", "vendedor", "almacen"].includes(assignment.rol.codigo))) {
        return reply
          .code(422)
          .send({ statusCode: 422, error: "Unprocessable", message: "Empleado inválido" });
      }
      nombre = u.nombre;
    }
    const updated = await req.tenantPrisma.pedidoEcommerce.update({
      where: { id },
      data: {
        asignadoAId: usuarioId,
        asignadoAt: usuarioId ? new Date() : null,
        eventos: {
          create: {
            tipo: usuarioId ? "asignado" : "desasignado",
            descripcion: usuarioId ? `Asignado a ${nombre}` : "Asignación retirada",
            visibleCliente: false,
          },
        },
      },
      include: { asignadoA: { select: { id: true, nombre: true } } },
    });
    if (usuarioId && usuarioId !== req.principal.userId) {
      try {
        await notificarUsuario(req.tenantPrisma, usuarioId, {
          tipo: "pedido_asignado",
          titulo: `Te asignaron el pedido ${pedido.folioPublico}`,
          cuerpo: "Tienes un pedido online para surtir.",
          link: "/pedidos",
          metadata: { pedidoId: id, folio: pedido.folioPublico },
        });
      } catch {
        // best-effort
      }
    }
    return updated;
  });

  app.post("/:id/transicionar", async (req, reply) => {
    req.requirePerm(PERMISSIONS.ECOMMERCE_PEDIDOS_GESTIONAR);
    const { id } = idParam.parse(req.params);
    const body = transicionSchema.parse(req.body);
    const scope = await getRetailAccessScope(req);
    const pedido = await req.tenantPrisma.pedidoEcommerce.findFirst({ where: ecommerceOrderWhere(scope, { id }) });
    if (!pedido) {
      return reply
        .code(404)
        .send({ statusCode: 404, error: "Not Found", message: "Pedido no encontrado" });
    }
    if (pedido.statusPedido === "cancelado" || pedido.statusPedido === "recogido") {
      return reply.code(409).send({
        statusCode: 409,
        error: "Conflict",
        message: `Pedido en estado ${pedido.statusPedido}, no permite transición`,
      });
    }
    if (pedido.statusPedido === "entregado") {
      return reply.code(409).send({
        statusCode: 409,
        error: "Conflict",
        message: "Pedido ya entregado — usar devolución de venta",
      });
    }
    if (
      body.nuevoEstado !== "cancelado" &&
      !flujoDe(pedido.metodoEnvio).includes(body.nuevoEstado)
    ) {
      return reply.code(409).send({
        statusCode: 409,
        error: "Conflict",
        message: `Estado "${body.nuevoEstado}" no aplica a un pedido con entrega "${pedido.metodoEnvio}"`,
      });
    }
    const tsField = ESTADO_TIMESTAMP[body.nuevoEstado];
    const etiquetas = await etiquetasDe(req.tenantPrisma);
    const label = labelDe(etiquetas, body.nuevoEstado);
    const updated = await req.tenantPrisma.pedidoEcommerce.update({
      where: { id },
      data: {
        statusPedido: body.nuevoEstado,
        ...(body.guiaTracking ? { guiaTracking: body.guiaTracking } : {}),
        ...(body.paqueteria ? { paqueteria: body.paqueteria } : {}),
        ...(body.nuevoEstado === "cancelado" && body.motivo
          ? { canceladoMotivo: body.motivo }
          : {}),
        ...(tsField ? { [tsField]: new Date() } : {}),
        eventos: {
          create: {
            tipo: `estado_${body.nuevoEstado}`,
            descripcion: body.motivo ?? label,
            visibleCliente: true,
          },
        },
      },
    });
    await notificarTransicion(req, app.emailProviderFactory(), updated, body.nuevoEstado);
    // Campana del cliente (si tiene cuenta): además del email.
    if (updated.clienteId) {
      try {
        await notificarCliente(req.tenantPrisma, updated.clienteId, {
          tipo: "pedido_estado",
          titulo: `Pedido ${updated.folioPublico}: ${label}`,
          cuerpo:
            body.nuevoEstado === "cancelado"
              ? `Tu pedido fue cancelado.${body.motivo ? ` Motivo: ${body.motivo}` : ""}`
              : `El estado de tu pedido cambió a "${label}".`,
          link: `/cuenta/pedidos/${updated.folioPublico}`,
          metadata: { folioPublico: updated.folioPublico, estado: body.nuevoEstado },
        });
      } catch {
        // best-effort
      }
    }
    return { ...updated, statusLabel: label };
  });

  // Hilo de mensajes pedido↔cliente (lado empleado).
  app.get("/:id/mensajes", async (req, reply) => {
    req.requirePerm(PERMISSIONS.ECOMMERCE_PEDIDOS_LEER);
    const { id } = idParam.parse(req.params);
    const scope = await getRetailAccessScope(req);
    if (!(await req.tenantPrisma.pedidoEcommerce.findFirst({ where: ecommerceOrderWhere(scope, { id }), select: { id: true } }))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Pedido no encontrado" });
    }
    const mensajes = await listarMensajes(req.tenantPrisma, id);
    await marcarHiloLeido(req.tenantPrisma, id, "empleado");
    return mensajes;
  });

  /**
   * Cobro en mostrador de un pedido que se paga al recoger: deja exactamente lo
   * mismo que un pago en línea (venta, inventario y avisos), así que el corte de
   * caja y el inventario cuadran igual por los dos caminos.
   */
  app.post("/:id/pago-recibido", async (req, reply) => {
    req.requirePerm(PERMISSIONS.ECOMMERCE_PEDIDOS_GESTIONAR);
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        metodo: z.enum(["efectivo", "tarjeta", "transferencia"]),
        referencia: z.string().trim().min(1).max(120).optional(),
      })
      .parse(req.body ?? {});
    const scope = await getRetailAccessScope(req);
    const pedido = await req.tenantPrisma.pedidoEcommerce.findFirst({ where: ecommerceOrderWhere(scope, { id }) });
    if (!pedido) {
      return reply
        .code(404)
        .send({ statusCode: 404, error: "Not Found", message: "Pedido no encontrado" });
    }
    if (pedido.metodoPago !== "cod") {
      return reply.code(409).send({
        statusCode: 409,
        error: "Conflict",
        message: "Este pedido no se cobra en mostrador; su pago viene del proveedor",
      });
    }
    try {
      const resultado = await confirmarPagoPedido(
        req.tenantPrisma,
        req.principal.userId,
        pedido,
        {
          status: "confirmado",
          montoCentavos: new Decimal(pedido.total.toString())
            .times(100)
            .toDecimalPlaces(0)
            .toNumber(),
        },
        app.emailProviderFactory(),
      );
      if (resultado.statusPago === "pago_confirmado")
        await req.tenantPrisma.pedidoEcommerce.update({
          where: { id },
          data: {
            eventos: {
              create: {
                tipo: "pago_mostrador",
                descripcion: `Cobrado en mostrador (${body.metodo})${body.referencia ? ` · ref ${body.referencia}` : ""}`,
                visibleCliente: true,
              },
            },
          },
        });
      return resultado;
    } catch (err) {
      if (err instanceof CheckoutError)
        return reply
          .code(err.statusCode)
          .send({ statusCode: err.statusCode, error: "Error", message: err.message });
      throw err;
    }
  });

  app.post("/:id/mensajes", async (req, reply) => {
    req.requirePerm(PERMISSIONS.ECOMMERCE_PEDIDOS_GESTIONAR);
    const { id } = idParam.parse(req.params);
    const { cuerpo } = z.object({ cuerpo: z.string().min(1).max(2000) }).parse(req.body);
    const scope = await getRetailAccessScope(req);
    if (!(await req.tenantPrisma.pedidoEcommerce.findFirst({ where: ecommerceOrderWhere(scope, { id }), select: { id: true } }))) {
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Pedido no encontrado" });
    }
    try {
      return await enviarMensajeEmpleado(req.tenantPrisma, req.principal.userId, id, cuerpo);
    } catch (err) {
      if (err instanceof MensajePedidoError) {
        return reply
          .code(err.statusCode)
          .send({ statusCode: err.statusCode, error: "Error", message: err.message });
      }
      throw err;
    }
  });

  // Tracking público (BFF pasa token de servicio; comprador valida con email)
  app.get("/seguimiento/:folio", async (req, reply) => {
    const folio = (req.params as { folio: string }).folio;
    const { email } = trackingQuery.parse(req.query);
    const [pedido, etiquetas] = await Promise.all([
      req.tenantPrisma.pedidoEcommerce.findUnique({
        where: { folioPublico: folio },
        include: { eventos: { where: { visibleCliente: true }, orderBy: { createdAt: "asc" } } },
      }),
      etiquetasDe(req.tenantPrisma),
    ]);
    if (!pedido || pedido.emailComprador.toLowerCase() !== email.toLowerCase()) {
      return reply
        .code(404)
        .send({ statusCode: 404, error: "Not Found", message: "Pedido no encontrado" });
    }
    return {
      folioPublico: pedido.folioPublico,
      statusPedido: pedido.statusPedido,
      statusLabel: labelDe(etiquetas, pedido.statusPedido),
      metodoEnvio: pedido.metodoEnvio,
      total: pedido.total,
      guiaTracking: pedido.guiaTracking,
      paqueteria: pedido.paqueteria,
      etiquetas,
      eventos: pedido.eventos.map((e) => ({
        tipo: e.tipo,
        descripcion: e.descripcion,
        fecha: e.createdAt,
      })),
    };
  });
};

export default pedidosEcommerceRoutes;
