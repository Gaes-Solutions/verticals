import type { FastifyInstance } from "fastify";
import { getTenantClient } from "@gaespos/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTestApp, createTenantUser, createTestTenant, loginTenantUser } from "./helpers.js";

const TENANT_SLUG = "test-quotes-1";
const OWNER_EMAIL = "owner-qt@test.local";
const OWNER_PASSWORD = "ChangeMe!2026";
const VENDOR_EMAIL = "vendedor-qt@test.local";
const VENDOR_PASSWORD = "ChangeMe!2026";
const ALMACEN_EMAIL = "almacen-qt@test.local";
const ALMACEN_PASSWORD = "ChangeMe!2026";
const CASHIER_EMAIL = "cajero-qt@test.local";
const CASHIER_PASSWORD = "ChangeMe!2026";
const OTHER_VENDOR_EMAIL = "vendedor-otro-qt@test.local";
const MANAGER_EMAIL = "gerente-qt@test.local";

let app: FastifyInstance;
let ownerToken: string;
let vendedorToken: string;
let almacenToken: string;
let cashierToken: string;
let otherVendorToken: string;
let managerToken: string;
let ownerUserId: string;
let vendorUserId: string;
let otherVendorUserId: string;
let sucursalId: string;
let otraSucursalId: string;
let cajaId: string;
let varianteId: string;
let clienteB2bSinAprobacion: string;
let clienteB2bConAprobacion: string;
let foreignQuoteId: string;
let foreignPedidoId: string;
let foreignVentaId: string;
let foreignCfdiId: string;
let foreignOcId: string;
let foreignCajaId: string;
let foreignOnlineRefundId: string;
let foreignDevolucionId: string;
let foreignCorteId: string;
let foreignBranchB2bId: string;
let foreignBranchB2cId: string;
let otherBranchSellerUserId: string;

function authOwner() {
  return { authorization: `Bearer ${ownerToken}` };
}
function authVendor() {
  return { authorization: `Bearer ${vendedorToken}` };
}
function authAlmacen() {
  return { authorization: `Bearer ${almacenToken}` };
}
function authCashier() {
  return { authorization: `Bearer ${cashierToken}` };
}
function authOtherVendor() {
  return { authorization: `Bearer ${otherVendorToken}` };
}
function authManager() {
  return { authorization: `Bearer ${managerToken}` };
}

beforeAll(async () => {
  app = await buildTestApp();
  await createTestTenant(TENANT_SLUG, "Tenant Quotes");
  const owner = await createTenantUser(TENANT_SLUG, {
    email: OWNER_EMAIL,
    password: OWNER_PASSWORD,
    rolCodigo: "dueno",
    nombre: "Owner QT",
  });
  const vendor = await createTenantUser(TENANT_SLUG, {
    email: VENDOR_EMAIL,
    password: VENDOR_PASSWORD,
    rolCodigo: "vendedor",
    nombre: "Vendedor QT",
  });
  const almacen = await createTenantUser(TENANT_SLUG, {
    email: ALMACEN_EMAIL,
    password: ALMACEN_PASSWORD,
    rolCodigo: "almacen",
    nombre: "Almacen QT",
  });
  const cashier = await createTenantUser(TENANT_SLUG, {
    email: CASHIER_EMAIL,
    password: CASHIER_PASSWORD,
    rolCodigo: "cajero",
    nombre: "Cajero QT",
  });
  const otherVendor = await createTenantUser(TENANT_SLUG, {
    email: OTHER_VENDOR_EMAIL,
    password: VENDOR_PASSWORD,
    rolCodigo: "vendedor",
    nombre: "Otro vendedor QT",
  });
  const manager = await createTenantUser(TENANT_SLUG, {
    email: MANAGER_EMAIL,
    password: OWNER_PASSWORD,
    rolCodigo: "gerente",
    nombre: "Gerente QT",
  });
  const otherBranchSeller = await createTenantUser(TENANT_SLUG, {
    email: "vendedor-sucursal-otra-qt@test.local",
    password: VENDOR_PASSWORD,
    rolCodigo: "vendedor",
    nombre: "Vendedor sucursal B",
  });
  otherBranchSellerUserId = otherBranchSeller.id;
  ownerUserId = owner.id;
  vendorUserId = vendor.id;
  otherVendorUserId = otherVendor.id;
  ownerToken = (await loginTenantUser(app, TENANT_SLUG, OWNER_EMAIL, OWNER_PASSWORD)).accessToken;
  vendedorToken = (await loginTenantUser(app, TENANT_SLUG, VENDOR_EMAIL, VENDOR_PASSWORD))
    .accessToken;
  almacenToken = (await loginTenantUser(app, TENANT_SLUG, ALMACEN_EMAIL, ALMACEN_PASSWORD))
    .accessToken;
  cashierToken = (await loginTenantUser(app, TENANT_SLUG, CASHIER_EMAIL, CASHIER_PASSWORD))
    .accessToken;
  otherVendorToken = (
    await loginTenantUser(app, TENANT_SLUG, OTHER_VENDOR_EMAIL, VENDOR_PASSWORD)
  ).accessToken;
  managerToken = (await loginTenantUser(app, TENANT_SLUG, MANAGER_EMAIL, OWNER_PASSWORD))
    .accessToken;

  const sucs = await app.inject({ method: "GET", url: "/t/sucursales", headers: authOwner() });
  const suc = (sucs.json() as Array<{ id: string; codigo: string }>).find(
    (s) => s.codigo === "SUC-PRINCIPAL",
  );
  if (!suc) throw new Error("seed sucursal");
  sucursalId = suc.id;
  const db = getTenantClient(TENANT_SLUG);
  await db.usuarioSucursal.createMany({
    data: [vendor.id, almacen.id, cashier.id, otherVendor.id, manager.id].map((usuarioId) => ({
      usuarioId,
      sucursalId,
      isPrimary: true,
    })),
    skipDuplicates: true,
  });
  const branch2 = await app.inject({
    method: "POST",
    url: "/t/sucursales",
    headers: authOwner(),
    payload: { codigo: "SUC-QT-OTRA", nombre: "Sucursal fuera de alcance" },
  });
  if (branch2.statusCode !== 201) throw new Error(`crear sucursal de alcance: ${branch2.body}`);
  otraSucursalId = branch2.json().id;
  await db.usuarioSucursal.deleteMany({ where: { usuarioId: otherBranchSeller.id } });
  await db.usuarioSucursal.create({
    data: { usuarioId: otherBranchSeller.id, sucursalId: otraSucursalId, isPrimary: true },
  });
  const cajas = await app.inject({ method: "GET", url: "/t/cajas", headers: authOwner() });
  const caja = (cajas.json() as Array<{ id: string; codigo: string }>).find(
    (c) => c.codigo === "CAJA-1",
  );
  if (!caja) throw new Error("seed caja");
  cajaId = caja.id;

  const prod = await app.inject({
    method: "POST",
    url: "/t/productos",
    headers: authOwner(),
    payload: {
      skuPadre: "QT-A",
      nombre: "Producto B2B",
      precioBase: "100",
      aplicaIva: false,
      tasaIva: "0",
    },
  });
  const v = (prod.json() as { variantes: Array<{ id: string }> }).variantes[0];
  if (!v) throw new Error("variante");
  varianteId = v.id;
  await db.inventarioSucursal.create({
    data: {
      varianteId,
      sucursalId: otraSucursalId,
      stockActual: "5",
      stockReservado: "0",
    },
  });

  await app.inject({
    method: "POST",
    url: "/t/inventario/ajustes",
    headers: authOwner(),
    payload: { varianteId, sucursalId, tipo: "ajuste_positivo", cantidad: "200", motivo: "seed" },
  });

  const c1 = await app.inject({
    method: "POST",
    url: "/t/clientes-b2b",
    headers: authOwner(),
    payload: {
      razonSocial: "Sin Aprobación SA",
      rfc: "SAP900101AB1",
      regimenFiscalSat: "601",
    },
  });
  clienteB2bSinAprobacion = c1.json().id;

  const c2 = await app.inject({
    method: "POST",
    url: "/t/clientes-b2b",
    headers: authOwner(),
    payload: {
      razonSocial: "Con Aprobación SA",
      rfc: "CAP900101AB1",
      regimenFiscalSat: "601",
      requiereAprobacionInterna: true,
      montoAprobacionRequired: "5000",
    },
  });
  clienteB2bConAprobacion = c2.json().id;

  await db.clienteB2bVendedorAsignado.createMany({
    data: [
      { clienteB2bId: clienteB2bSinAprobacion, usuarioId: vendorUserId, tipo: "principal" },
      { clienteB2bId: clienteB2bConAprobacion, usuarioId: otherVendorUserId, tipo: "principal" },
    ],
  });
  const foreignBranchB2b = await db.clienteB2b.create({
    data: {
      razonSocial: "Cliente exclusivo sucursal B",
      rfc: "FBR900101AAA",
      regimenFiscalSat: "601",
    },
  });
  foreignBranchB2bId = foreignBranchB2b.id;
  await db.clienteB2bVendedorAsignado.create({
    data: {
      clienteB2bId: foreignBranchB2b.id,
      usuarioId: otherBranchSeller.id,
      tipo: "principal",
    },
  });
  const foreignBranchB2c = await db.cliente.create({
    data: { nombre: "Cliente B2C exclusivo sucursal B", vendedorAsignadoId: otherBranchSeller.id },
  });
  foreignBranchB2cId = foreignBranchB2c.id;
  const foreignQuote = await db.cotizacion.create({
    data: {
      folio: "QT-FOREIGN-BRANCH",
      sucursalId: otraSucursalId,
      clienteB2bId: clienteB2bSinAprobacion,
      vendedorId: ownerUserId,
      fechaVencimiento: new Date(Date.now() + 86_400_000),
    },
  });
  foreignQuoteId = foreignQuote.id;
  const foreignPedido = await db.pedido.create({
    data: {
      folio: "PD-FOREIGN-BRANCH",
      sucursalId: otraSucursalId,
      clienteB2bId: clienteB2bSinAprobacion,
      vendedorId: ownerUserId,
    },
  });
  foreignPedidoId = foreignPedido.id;
  const foreignOc = await db.ordenCompra.create({
    data: {
      folio: "OC-FOREIGN-BRANCH",
      sucursalId: otraSucursalId,
      proveedorRfc: "XEXX010101000",
      proveedorRazonSocial: "Proveedor sintético",
      creadoPorUsuarioId: ownerUserId,
    },
  });
  foreignOcId = foreignOc.id;
  const foreignCaja = await db.caja.create({
    data: {
      sucursalId: otraSucursalId,
      codigo: "CAJA-FOREIGN",
      nombre: "Caja sucursal fuera de alcance",
    },
  });
  foreignCajaId = foreignCaja.id;
  const foreignApertura = await db.cajaApertura.create({
    data: {
      cajaId: foreignCaja.id,
      sucursalId: otraSucursalId,
      usuarioId: ownerUserId,
      montoInicial: "0",
    },
  });
  const foreignCorte = await db.corte.create({
    data: {
      aperturaId: foreignApertura.id,
      tipo: "X",
      numero: 1,
      desdeAt: new Date(),
      hastaAt: new Date(),
      ventasCount: 0,
      ventasTotal: "0",
      efectivoEsperado: "0",
      efectivoContado: "0",
      diferencia: "0",
      desglosePorMetodo: {},
      desgloseMovimientos: {},
      denominaciones: {},
      usuarioId: ownerUserId,
    },
  });
  foreignCorteId = foreignCorte.id;
  const foreignVenta = await db.venta.create({
    data: {
      folio: "VTA-FOREIGN-BRANCH",
      sucursalId: otraSucursalId,
      usuarioId: ownerUserId,
      estado: "cobrada",
      subtotal: "98765",
      total: "98765",
      totalCobrado: "98765",
      cobradaAt: new Date(),
    },
  });
  foreignVentaId = foreignVenta.id;
  const foreignDevolucion = await db.devolucion.create({
    data: {
      folio: "DEV-FOREIGN-BRANCH",
      sucursalId: otraSucursalId,
      usuarioId: ownerUserId,
      ventaId: foreignVenta.id,
      tipo: "parcial",
      motivo: "defectuoso",
      subtotalDevuelto: "10",
      totalDevuelto: "10",
      metodoReembolso: "efectivo",
    },
  });
  foreignDevolucionId = foreignDevolucion.id;
  const foreignOnlineOrder = await db.pedidoEcommerce.create({
    data: {
      folioPublico: "SCOPE-ONLINE-FOREIGN",
      clienteId: foreignBranchB2cId,
      emailComprador: "scope-b@example.invalid",
      subtotal: "10",
      total: "10",
      metodoEnvio: "paqueteria",
      statusPedido: "entregado",
      ventaIdGenerada: foreignVenta.id,
    },
  });
  const foreignOnlineRefund = await db.solicitudDevolucion.create({
    data: {
      folio: "SD-SCOPE-FOREIGN",
      pedidoEcommerceId: foreignOnlineOrder.id,
      clienteId: foreignBranchB2cId,
      motivo: "defectuoso",
      items: [{ varianteId, cantidad: 1 }],
    },
  });
  foreignOnlineRefundId = foreignOnlineRefund.id;
  const foreignCfdi = await db.cfdi.create({
    data: {
      ventaId: foreignVenta.id,
      serie: "SCOPE",
      folio: "001",
      formaPago: "01",
      usoCfdi: "G03",
      rfcEmisor: "AAA010101AAA",
      razonSocialEmisor: "Emisor sintético",
      regimenFiscalEmisor: "601",
      lugarExpedicion: "06000",
      rfcReceptor: "BBB010101BBB",
      razonSocialReceptor: "Receptor sintético",
      codigoPostalReceptor: "06000",
      regimenFiscalReceptor: "601",
      subtotal: "98765",
      total: "98765",
      emitidoPorId: ownerUserId,
      estado: "vigente",
    },
  });
  foreignCfdiId = foreignCfdi.id;

  await app.inject({
    method: "POST",
    url: `/t/cajas/${cajaId}/aperturar`,
    headers: authOwner(),
    payload: { montoInicial: "0" },
  });
});

afterAll(async () => {
  if (app) await app.close();
});

describe("flujo full: cotización borrador→enviar→aceptar→convertir pedido→preparar→enviar→entregar→convertir venta", () => {
  it("vendedor crea cotización en estado borrador", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/t/cotizaciones",
      headers: authVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        diasVigencia: 15,
        lineas: [{ varianteId, cantidad: "10" }],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { cotizacionId: string; folio: string; total: string };
    expect(body.folio).toMatch(/^QT-SUC-PRINCIPAL-\d{6}$/);
    expect(Number(body.total)).toBe(1000);

    const detalle = await app.inject({
      method: "GET",
      url: `/t/cotizaciones/${body.cotizacionId}`,
      headers: authOwner(),
    });
    expect((detalle.json() as { estado: string }).estado).toBe("borrador");
  });

  it("flujo full hasta venta cobrada con efectivo", async () => {
    const crearCot = await app.inject({
      method: "POST",
      url: "/t/cotizaciones",
      headers: authVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        diasVigencia: 15,
        lineas: [{ varianteId, cantidad: "20" }],
      },
    });
    const cotizacionId = crearCot.json().cotizacionId;

    const enviar = await app.inject({
      method: "POST",
      url: `/t/cotizaciones/${cotizacionId}/enviar`,
      headers: authVendor(),
      payload: { canal: "email", destino: "compras@cliente.com" },
    });
    expect(enviar.statusCode).toBe(200);
    expect(enviar.json().estado).toBe("enviada");
    expect(enviar.json().pdfUrl).toMatch(/\.pdf$/);

    const aceptar = await app.inject({
      method: "POST",
      url: `/t/cotizaciones/${cotizacionId}/aceptar`,
      headers: authOwner(),
    });
    expect(aceptar.statusCode).toBe(200);
    expect(aceptar.json().estado).toBe("aceptada");

    const convertir = await app.inject({
      method: "POST",
      url: `/t/cotizaciones/${cotizacionId}/convertir-pedido`,
      headers: authVendor(),
      payload: { ordenCompraCliente: "OC-12345" },
    });
    expect(convertir.statusCode).toBe(201);
    const pedidoBody = convertir.json() as {
      pedidoId: string;
      folio: string;
      total: string;
      estado: string;
      estadoAprobacion: string;
    };
    expect(pedidoBody.folio).toMatch(/^PD-SUC-PRINCIPAL-\d{6}$/);
    expect(pedidoBody.estado).toBe("creado");
    expect(pedidoBody.estadoAprobacion).toBe("no_requiere");

    const cotDetalle = await app.inject({
      method: "GET",
      url: `/t/cotizaciones/${cotizacionId}`,
      headers: authOwner(),
    });
    expect((cotDetalle.json() as { estado: string }).estado).toBe("convertida");
    expect((cotDetalle.json() as { pedidoId: string }).pedidoId).toBe(pedidoBody.pedidoId);

    const preparar = await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoBody.pedidoId}/preparar`,
      headers: authAlmacen(),
    });
    expect(preparar.statusCode).toBe(200);
    expect(preparar.json().estado).toBe("preparando");

    const enviar2 = await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoBody.pedidoId}/marcar-enviado`,
      headers: authAlmacen(),
      payload: {
        paqueteria: "Estafeta",
        trackingExterno: "EST-987654",
        trackingUrl: "https://estafeta.mx/track/EST-987654",
      },
    });
    expect(enviar2.statusCode).toBe(200);
    expect(enviar2.json().estado).toBe("enviado");

    const entregar = await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoBody.pedidoId}/marcar-entregado`,
      headers: authAlmacen(),
    });
    expect(entregar.statusCode).toBe(200);
    expect(entregar.json().estado).toBe("entregado");

    const stockBefore = await app.inject({
      method: "GET",
      url: `/t/inventario/${varianteId}/${sucursalId}`,
      headers: authOwner(),
    });
    const actualBefore = Number(stockBefore.json().stockActual);

    const convertirVenta = await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoBody.pedidoId}/convertir-venta`,
      headers: authCashier(),
      payload: {
        cajaId,
        pagos: [{ metodo: "efectivo", monto: "2000" }],
      },
    });
    expect(convertirVenta.statusCode).toBe(201);
    const ventaBody = convertirVenta.json() as {
      ventaId: string;
      folioVenta: string;
      total: string;
    };
    expect(ventaBody.folioVenta).toMatch(/^SUC-PRINCIPAL-\d{6}$/);
    expect(Number(ventaBody.total)).toBe(2000);

    const stockAfter = await app.inject({
      method: "GET",
      url: `/t/inventario/${varianteId}/${sucursalId}`,
      headers: authOwner(),
    });
    expect(Number(stockAfter.json().stockActual)).toBe(actualBefore - 20);

    const pedDetalle = await app.inject({
      method: "GET",
      url: `/t/pedidos/${pedidoBody.pedidoId}`,
      headers: authOwner(),
    });
    expect((pedDetalle.json() as { ventaId: string }).ventaId).toBe(ventaBody.ventaId);
  });
});

describe("aprobación interna B2B", () => {
  it("pedido sobre cliente con monto >= umbral → estadoAprobacion=pendiente", async () => {
    const ped = await app.inject({
      method: "POST",
      url: "/t/pedidos",
      headers: authOtherVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bConAprobacion,
        lineas: [{ varianteId, cantidad: "60" }],
      },
    });
    expect(ped.statusCode).toBe(201);
    expect(ped.json().estadoAprobacion).toBe("pendiente");

    const prepara = await app.inject({
      method: "POST",
      url: `/t/pedidos/${ped.json().pedidoId}/preparar`,
      headers: authAlmacen(),
    });
    expect(prepara.statusCode).toBe(409);
  });

  it("pedido bajo umbral → estadoAprobacion=no_requiere y permite preparar", async () => {
    const ped = await app.inject({
      method: "POST",
      url: "/t/pedidos",
      headers: authOtherVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bConAprobacion,
        lineas: [{ varianteId, cantidad: "10" }],
      },
    });
    expect(ped.json().estadoAprobacion).toBe("no_requiere");
    const prepara = await app.inject({
      method: "POST",
      url: `/t/pedidos/${ped.json().pedidoId}/preparar`,
      headers: authAlmacen(),
    });
    expect(prepara.statusCode).toBe(200);
  });

  it("owner aprueba pedido pendiente y luego almacen puede preparar", async () => {
    const ped = await app.inject({
      method: "POST",
      url: "/t/pedidos",
      headers: authOtherVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bConAprobacion,
        lineas: [{ varianteId, cantidad: "80" }],
      },
    });
    const pedidoId = ped.json().pedidoId;

    const aprob = await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/aprobar`,
      headers: authOwner(),
    });
    expect(aprob.statusCode).toBe(200);
    expect(aprob.json().estadoAprobacion).toBe("aprobada");

    const prep = await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/preparar`,
      headers: authAlmacen(),
    });
    expect(prep.statusCode).toBe(200);
  });

  it("rechazar pedido cambia estadoAprobacion=rechazada", async () => {
    const ped = await app.inject({
      method: "POST",
      url: "/t/pedidos",
      headers: authOtherVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bConAprobacion,
        lineas: [{ varianteId, cantidad: "70" }],
      },
    });
    const pedidoId = ped.json().pedidoId;
    const rech = await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/rechazar`,
      headers: authOwner(),
      payload: { motivo: "Cliente con historial deudor" },
    });
    expect(rech.statusCode).toBe(200);
    expect(rech.json().estadoAprobacion).toBe("rechazada");
  });

  it("vendedor sin PEDIDOS_APROBAR → 403", async () => {
    const ped = await app.inject({
      method: "POST",
      url: "/t/pedidos",
      headers: authOtherVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bConAprobacion,
        lineas: [{ varianteId, cantidad: "55" }],
      },
    });
    const pedidoId = ped.json().pedidoId;
    const res = await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/aprobar`,
      headers: authVendor(),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("validaciones state machine", () => {
  it("aceptar cotización en borrador (no enviada) → 409", async () => {
    const crear = await app.inject({
      method: "POST",
      url: "/t/cotizaciones",
      headers: authVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        diasVigencia: 15,
        lineas: [{ varianteId, cantidad: "1" }],
      },
    });
    const res = await app.inject({
      method: "POST",
      url: `/t/cotizaciones/${crear.json().cotizacionId}/aceptar`,
      headers: authOwner(),
    });
    expect(res.statusCode).toBe(409);
  });

  it("convertir cotización rechazada → 409", async () => {
    const crear = await app.inject({
      method: "POST",
      url: "/t/cotizaciones",
      headers: authVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        diasVigencia: 15,
        lineas: [{ varianteId, cantidad: "1" }],
      },
    });
    const cotId = crear.json().cotizacionId;
    await app.inject({
      method: "POST",
      url: `/t/cotizaciones/${cotId}/enviar`,
      headers: authVendor(),
      payload: { canal: "email" },
    });
    await app.inject({
      method: "POST",
      url: `/t/cotizaciones/${cotId}/rechazar`,
      headers: authOwner(),
      payload: { motivo: "ya no interesa" },
    });
    const res = await app.inject({
      method: "POST",
      url: `/t/cotizaciones/${cotId}/convertir-pedido`,
      headers: authVendor(),
      payload: {},
    });
    expect(res.statusCode).toBe(409);
  });

  it("entregar pedido sin pasar por enviado → 409", async () => {
    const ped = await app.inject({
      method: "POST",
      url: "/t/pedidos",
      headers: authVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        lineas: [{ varianteId, cantidad: "2" }],
      },
    });
    const res = await app.inject({
      method: "POST",
      url: `/t/pedidos/${ped.json().pedidoId}/marcar-entregado`,
      headers: authAlmacen(),
    });
    expect(res.statusCode).toBe(409);
  });

  it("convertir pedido NO entregado a venta → 409", async () => {
    const ped = await app.inject({
      method: "POST",
      url: "/t/pedidos",
      headers: authVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        lineas: [{ varianteId, cantidad: "3" }],
      },
    });
    const res = await app.inject({
      method: "POST",
      url: `/t/pedidos/${ped.json().pedidoId}/convertir-venta`,
      headers: authCashier(),
      payload: { cajaId, pagos: [{ metodo: "efectivo", monto: "300" }] },
    });
    expect(res.statusCode).toBe(409);
  });

  it("convertir cotización dos veces → 409", async () => {
    const crear = await app.inject({
      method: "POST",
      url: "/t/cotizaciones",
      headers: authVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        diasVigencia: 15,
        lineas: [{ varianteId, cantidad: "5" }],
      },
    });
    const cotId = crear.json().cotizacionId;
    await app.inject({
      method: "POST",
      url: `/t/cotizaciones/${cotId}/enviar`,
      headers: authVendor(),
      payload: { canal: "descarga" },
    });
    await app.inject({
      method: "POST",
      url: `/t/cotizaciones/${cotId}/aceptar`,
      headers: authOwner(),
    });
    const first = await app.inject({
      method: "POST",
      url: `/t/cotizaciones/${cotId}/convertir-pedido`,
      headers: authVendor(),
      payload: {},
    });
    expect(first.statusCode).toBe(201);
    const second = await app.inject({
      method: "POST",
      url: `/t/cotizaciones/${cotId}/convertir-pedido`,
      headers: authVendor(),
      payload: {},
    });
    expect(second.statusCode).toBe(409);
  });

  it("cancelar pedido entregado → 409", async () => {
    const ped = await app.inject({
      method: "POST",
      url: "/t/pedidos",
      headers: authVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        lineas: [{ varianteId, cantidad: "1" }],
      },
    });
    const pedidoId = ped.json().pedidoId;
    await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/preparar`,
      headers: authAlmacen(),
    });
    await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/marcar-enviado`,
      headers: authAlmacen(),
      payload: { paqueteria: "FedEx" },
    });
    await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/marcar-entregado`,
      headers: authAlmacen(),
    });
    const res = await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/cancelar`,
      headers: authOwner(),
      payload: { motivo: "tarde" },
    });
    expect(res.statusCode).toBe(409);
  });
});

describe("listado y filtros", () => {
  it("lista cotizaciones filtradas por clienteB2bId", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/t/cotizaciones?clienteB2bId=${clienteB2bSinAprobacion}`,
      headers: authOwner(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().total).toBeGreaterThanOrEqual(1);
  });

  it("lista pedidos pendientes de aprobación", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/t/pedidos?estadoAprobacion=pendiente",
      headers: authOwner(),
    });
    expect(res.statusCode).toBe(200);
    const items = (res.json() as { items: Array<{ estadoAprobacion: string }> }).items;
    expect(items.every((p) => p.estadoAprobacion === "pendiente")).toBe(true);
  });

  it("lista pedidos entregados", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/t/pedidos?estado=entregado",
      headers: authOwner(),
    });
    expect(res.statusCode).toBe(200);
    const items = (res.json() as { items: Array<{ estado: string }> }).items;
    expect(items.every((p) => p.estado === "entregado")).toBe(true);
  });
});

describe("convertir venta a crédito B2B usa la línea de crédito", () => {
  it("venta credito_b2b convertida desde pedido crea CxC automática", async () => {
    await app.inject({
      method: "POST",
      url: `/t/clientes-b2b/${clienteB2bSinAprobacion}/credito`,
      headers: authOwner(),
      payload: { lineaAutorizada: "50000", diasCredito: 30 },
    });

    const ped = await app.inject({
      method: "POST",
      url: "/t/pedidos",
      headers: authVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        lineas: [{ varianteId, cantidad: "5" }],
      },
    });
    const pedidoId = ped.json().pedidoId;
    await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/preparar`,
      headers: authAlmacen(),
    });
    await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/marcar-enviado`,
      headers: authAlmacen(),
      payload: { paqueteria: "DHL" },
    });
    await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/marcar-entregado`,
      headers: authAlmacen(),
    });

    const lineaInfoBefore = await app.inject({
      method: "GET",
      url: `/t/cxc/linea-credito?clienteB2bId=${clienteB2bSinAprobacion}`,
      headers: authOwner(),
    });
    const saldoBefore = Number(lineaInfoBefore.json().saldoCxcAbiertas);

    const convertir = await app.inject({
      method: "POST",
      url: `/t/pedidos/${pedidoId}/convertir-venta`,
      headers: authVendor(),
      payload: {
        cajaId,
        pagos: [{ metodo: "credito_b2b", monto: "500" }],
      },
    });
    expect(convertir.statusCode).toBe(201);

    const lineaInfoAfter = await app.inject({
      method: "GET",
      url: `/t/cxc/linea-credito?clienteB2bId=${clienteB2bSinAprobacion}`,
      headers: authOwner(),
    });
    expect(Number(lineaInfoAfter.json().saldoCxcAbiertas)).toBe(saldoBefore + 500);
  });
});

describe("aislamiento de sucursal y vendedor", () => {
  it("el vendedor solo ve y modifica sus clientes y cotizaciones asignadas", async () => {
    const cliente = await app.inject({
      method: "POST",
      url: "/t/clientes",
      headers: authVendor(),
      payload: { nombre: "Cliente privado del vendedor A" },
    });
    expect(cliente.statusCode, cliente.body).toBe(201);
    const clienteId = cliente.json().id as string;
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/clientes/${clienteId}`,
          headers: authOtherVendor(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/clientes/${clienteId}`,
          headers: authOwner(),
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/ventas/${foreignVentaId}/ticket`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/cortes/${foreignCorteId}/ticket`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/devoluciones/${foreignDevolucionId}`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/devoluciones/${foreignDevolucionId}`,
          headers: authOwner(),
        })
      ).statusCode,
    ).toBe(200);
    const devolucionesDeSucursalB = await app.inject({
      method: "GET",
      url: `/t/devoluciones?sucursalId=${otraSucursalId}`,
      headers: authManager(),
    });
    expect(devolucionesDeSucursalB.statusCode).toBe(200);
    expect(devolucionesDeSucursalB.json().total).toBe(0);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/t/ventas/${foreignVentaId}/devolver`,
          headers: authManager(),
          payload: {
            motivo: "defectuoso",
            metodoReembolso: "efectivo",
            lineas: [{ ventaLineaId: "irrelevante", cantidadDevuelta: "1" }],
          },
        })
      ).statusCode,
    ).toBe(404);

    const onlineRequestsManager = await app.inject({
      method: "GET",
      url: "/t/devoluciones-online?estado=solicitada",
      headers: authManager(),
    });
    expect(onlineRequestsManager.statusCode).toBe(200);
    expect(onlineRequestsManager.json().some((r: { id: string }) => r.id === foreignOnlineRefundId)).toBe(false);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/t/devoluciones-online/${foreignOnlineRefundId}/rechazar`,
          headers: authManager(),
          payload: { motivo: "No aplica" },
        })
      ).statusCode,
    ).toBe(404);
    const onlineRequestsOwner = await app.inject({
      method: "GET",
      url: "/t/devoluciones-online?estado=solicitada",
      headers: authOwner(),
    });
    expect(onlineRequestsOwner.json().some((r: { id: string }) => r.id === foreignOnlineRefundId)).toBe(true);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/clientes-b2b/${clienteB2bSinAprobacion}`,
          headers: authOtherVendor(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/clientes-b2b/${clienteB2bConAprobacion}`,
          headers: authOtherVendor(),
        })
      ).statusCode,
    ).toBe(200);

    const quote = await app.inject({
      method: "POST",
      url: "/t/cotizaciones",
      headers: authVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        lineas: [{ varianteId, cantidad: "1" }],
      },
    });
    expect(quote.statusCode, quote.body).toBe(201);
    const quoteId = quote.json().cotizacionId as string;
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/cotizaciones/${quoteId}`,
          headers: authOtherVendor(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/t/cotizaciones/${quoteId}/enviar`,
          headers: authOtherVendor(),
          payload: { canal: "descarga" },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/cotizaciones/${quoteId}`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(200);

    const order = await app.inject({
      method: "POST",
      url: "/t/pedidos",
      headers: authVendor(),
      payload: {
        sucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        lineas: [{ varianteId, cantidad: "1" }],
      },
    });
    expect(order.statusCode, order.body).toBe(201);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/pedidos/${order.json().pedidoId}`,
          headers: authOtherVendor(),
        })
      ).statusCode,
    ).toBe(404);
  });

  it("el gerente queda limitado a sus sucursales y el dueño conserva acceso global", async () => {
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/t/usuarios/${otherBranchSellerUserId}/sucursales`,
          headers: authManager(),
          payload: { sucursalId: otraSucursalId, isPrimary: true },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/clientes-b2b/${foreignBranchB2bId}`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/clientes-b2b/${foreignBranchB2bId}`,
          headers: authOwner(),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/clientes/${foreignBranchB2cId}`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/clientes/${foreignBranchB2cId}`,
          headers: authOwner(),
        })
      ).statusCode,
    ).toBe(200);

    const scopedStock = await app.inject({
      method: "GET",
      url: `/t/inventario/${varianteId}/${otraSucursalId}`,
      headers: authManager(),
    });
    expect(scopedStock.statusCode).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/inventario/${varianteId}/${otraSucursalId}`,
          headers: authOwner(),
        })
      ).statusCode,
    ).toBe(200);

    const transferAcrossBranches = await app.inject({
      method: "POST",
      url: "/t/inventario/transferencias",
      headers: authManager(),
      payload: {
        varianteId,
        sucursalOrigenId: sucursalId,
        sucursalDestinoId: otraSucursalId,
        cantidad: "1",
      },
    });
    expect(transferAcrossBranches.statusCode).toBe(403);
    const sameBranchTransfer = await app.inject({
      method: "POST",
      url: "/t/inventario/transferencias",
      headers: authManager(),
      payload: {
        varianteId,
        sucursalOrigenId: sucursalId,
        sucursalDestinoId: sucursalId,
        cantidad: "1",
      },
    });
    expect(sameBranchTransfer.statusCode).toBe(400);

    const requestedForeignBranch = await app.inject({
      method: "GET",
      url: `/t/cotizaciones?sucursalId=${otraSucursalId}`,
      headers: authManager(),
    });
    expect(requestedForeignBranch.statusCode).toBe(200);
    expect(requestedForeignBranch.json().total).toBe(0);

    const managerQuote = await app.inject({
      method: "GET",
      url: `/t/cotizaciones/${foreignQuoteId}`,
      headers: authManager(),
    });
    expect(managerQuote.statusCode).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/cotizaciones/${foreignQuoteId}`,
          headers: authOwner(),
        })
      ).statusCode,
    ).toBe(200);

    const managerSales = await app.inject({
      method: "GET",
      url: `/t/ventas?sucursalId=${otraSucursalId}`,
      headers: authManager(),
    });
    expect(managerSales.statusCode).toBe(200);
    expect(managerSales.json().total).toBe(0);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/ventas/${foreignVentaId}`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/ventas/${foreignVentaId}`,
          headers: authOwner(),
        })
      ).statusCode,
    ).toBe(200);
    const managerReport = await app.inject({
      method: "GET",
      url: "/t/reportes/resumen?dias=30",
      headers: authManager(),
    });
    const ownerReport = await app.inject({
      method: "GET",
      url: "/t/reportes/resumen?dias=30",
      headers: authOwner(),
    });
    expect(managerReport.statusCode).toBe(200);
    expect(ownerReport.statusCode).toBe(200);
    expect(ownerReport.json().totalPeriodo - managerReport.json().totalPeriodo).toBe(98765);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/cfdis/${foreignCfdiId}`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/cfdis/${foreignCfdiId}`,
          headers: authOwner(),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/cajas/${foreignCajaId}`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/cajas/${foreignCajaId}`,
          headers: authOwner(),
        })
      ).statusCode,
    ).toBe(200);
    const purchaseReadRole = await app.inject({
      method: "POST",
      url: "/t/roles",
      headers: authOwner(),
      payload: { codigo: "qa-manager-oc-read", nombre: "QA manager OC read", permisos: ["compras_oc.leer"] },
    });
    expect(purchaseReadRole.statusCode).toBe(201);
    const managerUser = await getTenantClient(TENANT_SLUG).usuario.findUniqueOrThrow({
      where: { email: MANAGER_EMAIL },
    });
    await getTenantClient(TENANT_SLUG).usuarioRol.create({
      data: { usuarioId: managerUser.id, rolId: purchaseReadRole.json().id as string },
    });
    const managerPurchaseOrders = await app.inject({
      method: "GET",
      url: `/t/ordenes-compra?sucursalId=${otraSucursalId}`,
      headers: authManager(),
    });
    expect(managerPurchaseOrders.statusCode).toBe(200);
    expect(managerPurchaseOrders.json()).toHaveLength(0);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/ordenes-compra/${foreignOcId}`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/ordenes-compra/${foreignOcId}`,
          headers: authOwner(),
        })
      ).statusCode,
    ).toBe(200);

    const createForeignOrder = await app.inject({
      method: "POST",
      url: "/t/pedidos",
      headers: authManager(),
      payload: {
        sucursalId: otraSucursalId,
        clienteB2bId: clienteB2bSinAprobacion,
        lineas: [{ varianteId, cantidad: "1" }],
      },
    });
    expect(createForeignOrder.statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/pedidos/${foreignPedidoId}`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/t/pedidos/${foreignPedidoId}/preparar`,
          headers: authManager(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/t/pedidos/${foreignPedidoId}`,
          headers: authOwner(),
        })
      ).statusCode,
    ).toBe(200);
  });

  it("limita todas las mutaciones de usuarios al alcance del gerente y conserva el del dueño", async () => {
    const permissions = [
      "usuarios.actualizar",
      "usuarios.archivar",
      "usuarios.asignar_rol",
      "usuarios.reset_password",
    ];
    const extraRole = await app.inject({
      method: "POST",
      url: "/t/roles",
      headers: authOwner(),
      payload: { codigo: "qa-manager-user-scope", nombre: "QA scope users", permisos: permissions },
    });
    expect(extraRole.statusCode, extraRole.body).toBe(201);
    const roleId = extraRole.json().id as string;
    const manager = await getTenantClient(TENANT_SLUG).usuario.findUniqueOrThrow({
      where: { email: MANAGER_EMAIL },
    });
    await getTenantClient(TENANT_SLUG).usuarioRol.create({ data: { usuarioId: manager.id, rolId: roleId } });

    const targetId = otherBranchSellerUserId;
    const managerHeaders = authManager();
    const outsideMutations = await Promise.all([
      app.inject({ method: "PATCH", url: `/t/usuarios/${targetId}`, headers: managerHeaders, payload: { nombre: "Alterado fuera de alcance" } }),
      app.inject({ method: "DELETE", url: `/t/usuarios/${targetId}`, headers: managerHeaders }),
      app.inject({ method: "POST", url: `/t/usuarios/${targetId}/roles`, headers: managerHeaders, payload: { rolId: roleId } }),
      app.inject({ method: "DELETE", url: `/t/usuarios/${targetId}/roles/${roleId}`, headers: managerHeaders }),
      app.inject({ method: "POST", url: `/t/usuarios/${targetId}/reset-password`, headers: managerHeaders, payload: { newPassword: "OutOfScope!2026" } }),
      app.inject({ method: "POST", url: `/t/usuarios/${targetId}/sucursales`, headers: managerHeaders, payload: { sucursalId, isPrimary: true } }),
    ]);
    expect(outsideMutations.map((response) => response.statusCode)).toEqual([404, 404, 404, 404, 404, 404]);
    const unchangedTarget = await getTenantClient(TENANT_SLUG).usuario.findUniqueOrThrow({
      where: { id: targetId },
      include: { sucursales: true, roles: true },
    });
    expect(unchangedTarget.nombre).toBe("Vendedor sucursal B");
    expect(unchangedTarget.isActive).toBe(true);
    expect(unchangedTarget.sucursales.map((branch) => branch.sucursalId)).toEqual([otraSucursalId]);
    expect(unchangedTarget.roles.some((assigned) => assigned.rolId === roleId)).toBe(false);

    const ownerUpdate = await app.inject({
      method: "PATCH",
      url: `/t/usuarios/${targetId}`,
      headers: authOwner(),
      payload: { nombre: "Vendedor sucursal B" },
    });
    expect(ownerUpdate.statusCode, ownerUpdate.body).toBe(200);
    const ownerGrant = await app.inject({
      method: "POST",
      url: `/t/usuarios/${targetId}/roles`,
      headers: authOwner(),
      payload: { rolId: roleId },
    });
    expect(ownerGrant.statusCode).toBe(204);
    const ownerRevoke = await app.inject({
      method: "DELETE",
      url: `/t/usuarios/${targetId}/roles/${roleId}`,
      headers: authOwner(),
    });
    expect(ownerRevoke.statusCode).toBe(204);
    const ownerReset = await app.inject({
      method: "POST",
      url: `/t/usuarios/${targetId}/reset-password`,
      headers: authOwner(),
      payload: { newPassword: "OwnerReset!2026" },
    });
    expect(ownerReset.statusCode).toBe(204);
    const ownerArchive = await app.inject({
      method: "DELETE",
      url: `/t/usuarios/${targetId}`,
      headers: authOwner(),
    });
    expect(ownerArchive.statusCode).toBe(200);
  });
});
