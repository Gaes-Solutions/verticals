import { randomUUID } from "node:crypto";
import type { FiscalProvider } from "@gaespos/fiscal";
import { PERMISSIONS } from "@gaespos/permissions";
import type { FastifyRequest } from "fastify";
import {
  DevolucionError,
  type DevolucionMotivo,
  type DevolucionReembolsoMetodo,
  procesarDevolucion,
} from "../devoluciones/service.js";
import { notificarCliente, notificarUsuariosConPermiso } from "../notificaciones/service.js";

type TenantClient = FastifyRequest["tenantPrisma"];

export class DevolucionOnlineError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "DevolucionOnlineError";
  }
}

/** Estados del pedido en los que el cliente puede pedir devolución. */
const ESTADOS_DEVOLUBLES = ["entregado", "recogido"] as const;

export interface ItemSolicitud {
  varianteId: string;
  nombre: string;
  cantidad: number;
}

export interface SolicitarDevolucionInput {
  motivo: DevolucionMotivo;
  descripcion?: string | undefined;
  items: ItemSolicitud[];
  fotos?: string[] | undefined;
}

async function nextFolioSolicitud(
  client: Pick<TenantClient, "solicitudDevolucion">,
): Promise<string> {
  const count = await client.solicitudDevolucion.count();
  return `SD-${String(count + 1).padStart(5, "0")}`;
}

/** Rechazo definido por datos del negocio (no una caída): reintentar igual volvería a fallar. */
export function isRejectedRefundInput(err: unknown): boolean {
  return (
    (err instanceof DevolucionError || err instanceof DevolucionOnlineError) && err.statusCode < 500
  );
}

/** El cliente solicita devolver (parte de) un pedido entregado/recogido. */
export async function solicitarDevolucion(
  client: TenantClient,
  clienteId: string,
  folio: string,
  input: SolicitarDevolucionInput,
): Promise<{ id: string; folio: string; estado: string }> {
  const pedido = await client.pedidoEcommerce.findUnique({
    where: { folioPublico: folio },
    select: {
      id: true,
      clienteId: true,
      statusPedido: true,
      ventaIdGenerada: true,
      folioPublico: true,
      items: true,
    },
  });
  if (!pedido || pedido.clienteId !== clienteId) {
    throw new DevolucionOnlineError(404, "Pedido no encontrado");
  }
  if (!ESTADOS_DEVOLUBLES.includes(pedido.statusPedido as (typeof ESTADOS_DEVOLUBLES)[number])) {
    throw new DevolucionOnlineError(
      409,
      "Solo puedes solicitar devolución de pedidos entregados o recogidos",
    );
  }
  if (!pedido.ventaIdGenerada) {
    throw new DevolucionOnlineError(409, "Este pedido no tiene una venta asociada para reembolsar");
  }
  if (!input.items.length) {
    throw new DevolucionOnlineError(422, "Selecciona al menos un artículo a devolver");
  }
  const vendidas = await client.ventaLinea.findMany({
    where: { ventaId: pedido.ventaIdGenerada },
    select: { varianteId: true, cantidad: true },
  });
  const limites = new Map<string, number>();
  for (const linea of vendidas)
    limites.set(linea.varianteId, (limites.get(linea.varianteId) ?? 0) + Number(linea.cantidad));
  const seleccionadas = new Set<string>();
  for (const item of input.items) {
    const maximo = limites.get(item.varianteId);
    if (
      seleccionadas.has(item.varianteId) ||
      maximo == null ||
      !Number.isInteger(item.cantidad) ||
      item.cantidad <= 0 ||
      item.cantidad > maximo
    )
      throw new DevolucionOnlineError(
        422,
        "Revisa los artículos y cantidades: solo puedes devolver lo comprado en este pedido.",
      );
    seleccionadas.add(item.varianteId);
  }
  // Serialize request creation and numeric folio allocation within this tenant.
  // Checking outside the transaction lets two tabs create the same request.
  const solicitud = await client.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':solicitud_devolucion', 7710024))`;
      const abierta = await tx.solicitudDevolucion.findFirst({
        where: { pedidoEcommerceId: pedido.id, estado: { in: ["solicitada", "aprobada"] } },
      });
      if (abierta) {
        throw new DevolucionOnlineError(
          409,
          "Ya existe una solicitud de devolución para este pedido",
        );
      }

      const folioSolicitud = await nextFolioSolicitud(tx);
      return await tx.solicitudDevolucion.create({
        data: {
          folio: folioSolicitud,
          pedidoEcommerceId: pedido.id,
          clienteId,
          motivo: input.motivo,
          ...(input.descripcion ? { descripcion: input.descripcion } : {}),
          items: input.items as object,
          fotos: (input.fotos ?? []) as object,
        },
      });
    },
    { isolationLevel: "ReadCommitted" },
  );

  await notificarUsuariosConPermiso(client, PERMISSIONS.VENTAS_DEVOLVER, {
    tipo: "devolucion_solicitada",
    titulo: `Devolución solicitada · ${pedido.folioPublico}`,
    cuerpo: "Un cliente solicitó devolver artículos de su pedido.",
    link: "/pedidos",
    metadata: { solicitudId: solicitud.id, folio: pedido.folioPublico },
  });

  return { id: solicitud.id, folio: solicitud.folio, estado: solicitud.estado };
}

export async function listarSolicitudesCliente(
  client: TenantClient,
  clienteId: string,
): Promise<unknown[]> {
  return client.solicitudDevolucion.findMany({
    where: { clienteId },
    orderBy: { createdAt: "desc" },
    include: { pedido: { select: { folioPublico: true } } },
  });
}

export async function listarSolicitudesAdmin(
  client: TenantClient,
  estado?: string,
  sucursalIds?: string[],
): Promise<unknown[]> {
  return client.solicitudDevolucion.findMany({
    where: {
      ...(estado ? { estado: estado as never } : {}),
      ...(sucursalIds
        ? {
            pedido: {
              OR: [
                { ventaGenerada: { sucursalId: { in: sucursalIds } } },
                { ventaIdGenerada: null, sucursalPickupId: { in: sucursalIds } },
              ],
            },
          }
        : {}),
    },
    orderBy: { createdAt: "desc" },
    include: {
      pedido: { select: { folioPublico: true, emailComprador: true } },
      bankRefund: { select: { state: true, refundId: true, amountCents: true, lastError: true } },
      cliente: { select: { nombre: true } },
    },
  });
}

/**
 * Aprueba la solicitud: genera la Devolucion real contra la venta ligada al
 * pedido (repone stock si se recibió + reembolso) reusando el módulo
 * de devoluciones del POS, y marca el pedido como reembolsado.
 */
export async function aprobarSolicitud(
  client: TenantClient,
  provider: FiscalProvider,
  requestedUserId: string,
  solicitudId: string,
  requestedInput: {
    metodoReembolso: DevolucionReembolsoMetodo;
    reponeStock?: boolean;
    cajaId?: string;
  },
): Promise<{ devolucionId: string; folio: string; totalDevuelto: string }> {
  const solicitud = await client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ${solicitudId}, 7710023))`;
    if (await tx.onlineBankRefund.findUnique({ where: { solicitudId } }))
      throw new DevolucionOnlineError(409, "La solicitud tiene un reembolso bancario en curso");
    const current = await tx.solicitudDevolucion.findUnique({
      where: { id: solicitudId },
      include: { pedido: true, devolucion: true },
    });
    if (!current) throw new DevolucionOnlineError(404, "Solicitud no encontrada");
    if (current.estado === "aprobada" && current.devolucion) return current;
    if (current.estado !== "solicitada")
      throw new DevolucionOnlineError(409, "La solicitud ya no está pendiente");
    if (current.approvalKey) return current;
    return tx.solicitudDevolucion.update({
      where: { id: solicitudId },
      data: {
        approvalKey: randomUUID(),
        approvalRequest: requestedInput,
        approvalUserId: requestedUserId,
      },
      include: { pedido: true, devolucion: true },
    });
  });
  if (solicitud.estado === "aprobada" && solicitud.devolucion)
    return {
      devolucionId: solicitud.devolucion.id,
      folio: solicitud.devolucion.folio,
      totalDevuelto: solicitud.devolucion.totalDevuelto.toString(),
    };
  const input = solicitud.approvalRequest as typeof requestedInput;
  const usuarioId = solicitud.approvalUserId ?? requestedUserId;

  let result: Awaited<ReturnType<typeof procesarDevolucion>>;
  try {
    result = await devolverVentaDelPedido(client, provider, usuarioId, solicitud, input);
  } catch (err) {
    if (isRejectedRefundInput(err) && solicitud.approvalKey)
      await liberarAprobacion(client, solicitudId, solicitud.approvalKey);
    throw err;
  }

  const resolved = await client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ${solicitudId}, 7710023))`;
    const current = await tx.solicitudDevolucion.findUniqueOrThrow({ where: { id: solicitudId } });
    if (current.estado === "aprobada") return false;
    await tx.solicitudDevolucion.update({
      where: { id: solicitudId },
      data: {
        estado: "aprobada",
        devolucionId: result.devolucionId,
        resueltaPorId: usuarioId,
        resueltaAt: new Date(),
      },
    });
    await tx.pedidoEcommerce.update({
      where: { id: solicitud.pedidoEcommerceId },
      data: {
        ...(Number(result.totalDevuelto) >= Number(solicitud.pedido.total)
          ? { statusPago: "reembolsado" as const }
          : {}),
        eventos: {
          create: {
            tipo: "devolucion_aprobada",
            descripcion: `Devolución aprobada (${result.folio}). Reembolso $${result.totalDevuelto}.`,
            visibleCliente: true,
          },
        },
      },
    });

    return true;
  });
  if (resolved)
    await notificarCliente(client, solicitud.clienteId, {
      tipo: "devolucion_resuelta",
      titulo: `Devolución aprobada · ${solicitud.pedido.folioPublico}`,
      cuerpo: `Tu devolución fue aprobada. Reembolso por $${result.totalDevuelto}.`,
      link: `/cuenta/pedidos/${solicitud.pedido.folioPublico}`,
      metadata: { folioPublico: solicitud.pedido.folioPublico, estado: "aprobada" },
    });

  return {
    devolucionId: result.devolucionId,
    folio: result.folio,
    totalDevuelto: result.totalDevuelto,
  };
}

/** Genera la devolución contra la venta ligada al pedido, con la clave durable de la aprobación. */
async function devolverVentaDelPedido(
  client: TenantClient,
  provider: FiscalProvider,
  usuarioId: string,
  solicitud: {
    approvalKey: string | null;
    motivo: DevolucionMotivo;
    items: unknown;
    pedido: { ventaIdGenerada: string | null; folioPublico: string };
  },
  input: { metodoReembolso: DevolucionReembolsoMetodo; reponeStock?: boolean; cajaId?: string },
) {
  const ventaId = solicitud.pedido.ventaIdGenerada;
  if (!ventaId) throw new DevolucionOnlineError(409, "El pedido no tiene venta asociada");

  // Mapear los items solicitados (por varianteId) a las líneas de la venta.
  const venta = await client.venta.findUnique({
    where: { id: ventaId },
    include: { lineas: { select: { id: true, varianteId: true } } },
  });
  if (!venta) throw new DevolucionOnlineError(409, "Venta asociada no encontrada");

  const items = (Array.isArray(solicitud.items)
    ? solicitud.items
    : []) as unknown as ItemSolicitud[];
  const lineas = items
    .map((it) => {
      const ventaLinea = venta.lineas.find((l) => l.varianteId === it.varianteId);
      if (!ventaLinea) return null;
      return { ventaLineaId: ventaLinea.id, cantidadDevuelta: String(it.cantidad) };
    })
    .filter((l): l is { ventaLineaId: string; cantidadDevuelta: string } => l !== null);

  if (!lineas.length) {
    throw new DevolucionOnlineError(422, "No se pudieron mapear los artículos a la venta");
  }

  return procesarDevolucion(client, provider, usuarioId, ventaId, {
    ...(solicitud.approvalKey ? { idempotencyKey: solicitud.approvalKey } : {}),
    motivo: solicitud.motivo,
    metodoReembolso: input.metodoReembolso,
    reponeStockDefault: input.reponeStock ?? false,
    ...(input.cajaId ? { cajaId: input.cajaId } : {}),
    notas: `Devolución online ${solicitud.pedido.folioPublico}`,
    lineas,
  });
}

/**
 * Si la devolución se rechazó sin guardarse (caja cerrada, artículo ausente…), la
 * solicitud vuelve a pendiente para corregir los datos o rechazarla; si no, quedaría
 * atada para siempre a una aprobación que nunca puede prosperar.
 */
async function liberarAprobacion(client: TenantClient, solicitudId: string, approvalKey: string) {
  await client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ${solicitudId}, 7710023))`;
    if (await tx.devolucionAttempt.findFirst({ where: { key: approvalKey } })) return;
    await tx.solicitudDevolucion.updateMany({
      where: { id: solicitudId, estado: "solicitada", approvalKey },
      data: { approvalKey: null, approvalUserId: null },
    });
  });
}

export async function rechazarSolicitud(
  client: TenantClient,
  usuarioId: string,
  solicitudId: string,
  motivo: string,
): Promise<{ id: string; estado: string }> {
  const solicitud = await client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ${solicitudId}, 7710023))`;
    if (await tx.onlineBankRefund.findUnique({ where: { solicitudId } }))
      throw new DevolucionOnlineError(409, "La solicitud tiene un reembolso bancario en curso");
    const current = await tx.solicitudDevolucion.findUnique({
      where: { id: solicitudId },
      include: { pedido: { select: { folioPublico: true } } },
    });
    if (!current || current.estado !== "solicitada" || current.approvalKey)
      throw new DevolucionOnlineError(409, "La solicitud ya no está pendiente");
    await tx.solicitudDevolucion.update({
      where: { id: solicitudId },
      data: {
        estado: "rechazada",
        rechazoMotivo: motivo,
        resueltaPorId: usuarioId,
        resueltaAt: new Date(),
      },
    });
    return current;
  });
  await notificarCliente(client, solicitud.clienteId, {
    tipo: "devolucion_resuelta",
    titulo: `Devolución rechazada · ${solicitud.pedido.folioPublico}`,
    cuerpo: `Tu solicitud no procedió. Motivo: ${motivo}`,
    link: `/cuenta/pedidos/${solicitud.pedido.folioPublico}`,
    metadata: { folioPublico: solicitud.pedido.folioPublico, estado: "rechazada" },
  });
  return { id: solicitudId, estado: "rechazada" };
}
