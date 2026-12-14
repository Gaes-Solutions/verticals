import { getTenantClient } from "@gaespos/db";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTestApp, createTenantUser, createTestTenant, loginTenantUser } from "./helpers.js";

const slug = "test-retail-client-branch-scope";
let app: FastifyInstance;
let ownerToken: string;
let cashierAToken: string;
let cashierBToken: string;
let accountantAToken: string;
let accountantBToken: string;
let sellerAToken: string;
let managerAToken: string;
let warehouseAToken: string;
let ownerId: string;
let cashierAId: string;
let sellerAId: string;
let branchAId: string;
let branchBId: string;
let b2cAId: string;
let b2cBId: string;
let sellerB2cId: string;
let b2bAId: string;
let b2bBId: string;
let branchBPickupOrderId: string;
let branchAAssignedOrderId: string;
let branchBAssignedOrderId: string;
let branchASaleOrderId: string;
let branchBSaleOrderId: string;
let warehouseAId: string;
let warehouseBId: string;

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  app = await buildTestApp();
  await createTestTenant(slug, "Retail client scope QA");
  const owner = await createTenantUser(slug, {
    email: "scope-owner@example.invalid",
    password: "ScopeQA!2026",
    rolCodigo: "dueno",
  });
  ownerId = owner.id;
  ownerToken = (await loginTenantUser(app, slug, "scope-owner@example.invalid", "ScopeQA!2026")).accessToken;

  const cashA = await createTenantUser(slug, {
    email: "scope-cash-a@example.invalid",
    password: "ScopeQA!2026",
    rolCodigo: "cajero",
  });
  const counterA = await createTenantUser(slug, {
    email: "scope-counter-a@example.invalid",
    password: "ScopeQA!2026",
    rolCodigo: "contador_interno",
  });
  const cashB = await createTenantUser(slug, {
    email: "scope-cash-b@example.invalid",
    password: "ScopeQA!2026",
    rolCodigo: "cajero",
  });
  const sellerA = await createTenantUser(slug, {
    email: "scope-seller-a@example.invalid",
    password: "ScopeQA!2026",
    rolCodigo: "vendedor",
  });
  sellerAId = sellerA.id;
  sellerAToken = (await loginTenantUser(app, slug, "scope-seller-a@example.invalid", "ScopeQA!2026")).accessToken;
  const accountantB = await createTenantUser(slug, {
    email: "scope-counter-b@example.invalid",
    password: "ScopeQA!2026",
    rolCodigo: "contador_interno",
  });
  cashierAId = cashA.id;
  cashierAToken = (await loginTenantUser(app, slug, "scope-cash-a@example.invalid", "ScopeQA!2026")).accessToken;
  accountantAToken = (await loginTenantUser(app, slug, "scope-counter-a@example.invalid", "ScopeQA!2026")).accessToken;
  cashierBToken = (await loginTenantUser(app, slug, "scope-cash-b@example.invalid", "ScopeQA!2026")).accessToken;
  accountantBToken = (await loginTenantUser(app, slug, "scope-counter-b@example.invalid", "ScopeQA!2026")).accessToken;

  const db = getTenantClient(slug);
  branchAId = (await db.sucursal.findFirstOrThrow({ where: { isDefault: true } })).id;
  const branchB = await db.sucursal.create({ data: { codigo: "SCOPE-B", nombre: "Sucursal B scope" } });
  branchBId = branchB.id;
  const managerA = await createTenantUser(slug, {
    email: "scope-manager-a@example.invalid",
    password: "ScopeQA!2026",
    rolCodigo: "gerente",
  });
  const warehouseA = await createTenantUser(slug, {
    email: "scope-warehouse-a@example.invalid",
    password: "ScopeQA!2026",
    rolCodigo: "almacen",
  });
  const warehouseB = await createTenantUser(slug, {
    email: "scope-warehouse-b@example.invalid",
    password: "ScopeQA!2026",
    rolCodigo: "almacen",
  });
  managerAToken = (await loginTenantUser(app, slug, "scope-manager-a@example.invalid", "ScopeQA!2026")).accessToken;
  warehouseAToken = (await loginTenantUser(app, slug, "scope-warehouse-a@example.invalid", "ScopeQA!2026")).accessToken;
  warehouseAId = warehouseA.id;
  warehouseBId = warehouseB.id;
  const scopedUsers = [cashA.id, counterA.id, sellerA.id, cashB.id, accountantB.id, managerA.id, warehouseA.id, warehouseB.id];
  await db.usuarioSucursal.deleteMany({ where: { usuarioId: { in: scopedUsers } } });
  await db.usuarioSucursal.createMany({
    data: [
      ...[cashA.id, counterA.id, sellerA.id, managerA.id, warehouseA.id].map((usuarioId) => ({ usuarioId, sucursalId: branchAId, isPrimary: true })),
      ...[cashB.id, accountantB.id, warehouseB.id].map((usuarioId) => ({ usuarioId, sucursalId: branchB.id, isPrimary: true })),
    ],
  });
  const sellerRole = await db.rol.findUniqueOrThrow({ where: { codigo: "vendedor" } });
  const sellerPermissions = Array.isArray(sellerRole.permisos) ? sellerRole.permisos : [];
  await db.rol.update({
    where: { id: sellerRole.id },
    data: { permisos: [...new Set([...sellerPermissions, "ecommerce.pedidos_gestionar"])] },
  });
  sellerAToken = (await loginTenantUser(app, slug, "scope-seller-a@example.invalid", "ScopeQA!2026")).accessToken;

  const b2cA = await db.cliente.create({ data: { nombre: "B2C venta sucursal A", emailPrincipal: "secret-a@example.invalid", telefonoPrincipal: "5551111111", vendedorAsignadoId: cashA.id, notas: "Nota privada QA", fechaNacimiento: new Date("1990-01-01"), direccionFacturacion: { calle: "Privada 1" } } });
  const b2cB = await db.cliente.create({ data: { nombre: "B2C venta sucursal B", emailPrincipal: "secret-b@example.invalid", telefonoPrincipal: "5552222222", notas: "Nota privada QA B", fechaNacimiento: new Date("1990-01-01"), direccionFacturacion: { calle: "Privada 2" } } });
  const sellerB2c = await db.cliente.create({ data: { nombre: "B2C cliente seller A", vendedorAsignadoId: sellerA.id } });
  b2cAId = b2cA.id;
  b2cBId = b2cB.id;
  sellerB2cId = sellerB2c.id;
  const b2bA = await db.clienteB2b.create({
    data: { razonSocial: "B2B venta sucursal A SA", rfc: "SCP900101AA1", regimenFiscalSat: "601", emailPrincipal: "b2b-secret-a@example.invalid", telefonoPrincipal: "5553333333", notas: "Nota B2B privada", direccionFiscal: { calle: "B2B privada" } },
  });
  const b2bB = await db.clienteB2b.create({
    data: { razonSocial: "B2B venta sucursal B SA", rfc: "SCP900101BB2", regimenFiscalSat: "601", emailPrincipal: "b2b-secret-b@example.invalid", telefonoPrincipal: "5554444444", notas: "Nota B2B privada B", direccionFiscal: { calle: "B2B privada B" } },
  });
  b2bAId = b2bA.id;
  b2bBId = b2bB.id;
  await db.clienteB2bVendedorAsignado.createMany({
    data: [
      { clienteB2bId: b2bA.id, usuarioId: cashA.id, tipo: "principal" },
      { clienteB2bId: b2bA.id, usuarioId: sellerA.id, tipo: "secundario" },
      { clienteB2bId: b2bB.id, usuarioId: cashB.id, tipo: "principal" },
    ],
  });
  await db.venta.createMany({
    data: [
      { folio: "SCOPE-A-B2C", sucursalId: branchAId, usuarioId: ownerId, clienteId: b2cA.id, estado: "cobrada" },
      { folio: "SCOPE-B-B2C", sucursalId: branchBId, usuarioId: ownerId, clienteId: b2cB.id, estado: "cobrada" },
      { folio: "SCOPE-A-B2B", sucursalId: branchAId, usuarioId: ownerId, clienteB2bId: b2bA.id, estado: "cobrada" },
      { folio: "SCOPE-B-B2B", sucursalId: branchBId, usuarioId: ownerId, clienteB2bId: b2bB.id, estado: "cobrada" },
    ],
  });
  await db.clienteB2bCredito.create({
    data: {
      clienteB2bId: b2bA.id,
      lineaAutorizada: "10000",
      diasCredito: 30,
      garantiaDocumentada: "Garantía confidencial QA",
      aprobadoPorId: ownerId,
      notasAutorizacion: "Autorización confidencial QA",
    },
  });
  const saleA = await db.venta.create({ data: { folio: "SCOPE-ORDER-SALE-A", sucursalId: branchAId, usuarioId: ownerId, total: "10" } });
  const saleB = await db.venta.create({ data: { folio: "SCOPE-ORDER-SALE-B", sucursalId: branchBId, usuarioId: ownerId, total: "10" } });
  const pickupB = await db.pedidoEcommerce.create({
    data: { folioPublico: "SCOPE-PICKUP-B", emailComprador: "pickup-b@example.invalid", subtotal: "10", total: "10", metodoEnvio: "click_collect", sucursalPickupId: branchBId, metodoPago: "cod" },
  });
  branchBPickupOrderId = pickupB.id;
  const assignedA = await db.pedidoEcommerce.create({
    data: { folioPublico: "SCOPE-ASSIGNED-A", emailComprador: "assigned-a@example.invalid", subtotal: "10", total: "10", metodoEnvio: "paqueteria", asignadoAId: warehouseA.id },
  });
  branchAAssignedOrderId = assignedA.id;
  const assignedB = await db.pedidoEcommerce.create({
    data: { folioPublico: "SCOPE-ASSIGNED-B", emailComprador: "assigned-b@example.invalid", subtotal: "10", total: "10", metodoEnvio: "paqueteria", asignadoAId: warehouseB.id },
  });
  branchBAssignedOrderId = assignedB.id;
  const saleOrderA = await db.pedidoEcommerce.create({
    data: { folioPublico: "SCOPE-SALE-A", emailComprador: "sale-a@example.invalid", subtotal: "10", total: "10", metodoEnvio: "paqueteria", ventaIdGenerada: saleA.id },
  });
  branchASaleOrderId = saleOrderA.id;
  const saleOrderB = await db.pedidoEcommerce.create({
    data: { folioPublico: "SCOPE-SALE-B", emailComprador: "sale-b@example.invalid", subtotal: "10", total: "10", metodoEnvio: "paqueteria", ventaIdGenerada: saleB.id },
  });
  branchBSaleOrderId = saleOrderB.id;
});

afterAll(async () => {
  await app?.close();
});

describe("retail customer branch scopes", () => {
  it("blocks internal click-and-collect checkout targeting a different branch", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/t/checkout/iniciar",
      headers: auth(sellerAToken),
      payload: {
        carritoId: "cart-not-reached-after-scope-check",
        emailComprador: "scope-buyer@example.invalid",
        metodoPago: "cod",
        proveedorPago: "mock",
        metodoEnvio: "click_collect",
        sucursalPickupId: branchBId,
      },
    });
    expect(response.statusCode).toBe(403);
  });

  it.each([
    ["cajero", () => cashierAToken, () => cashierBToken],
    ["contador", () => accountantAToken, () => accountantBToken],
  ])("%s reads customer details only from its assigned branch", async (_role, tokenA, tokenB) => {
    const a = auth(tokenA());
    const b = auth(tokenB());
    const b2cDetailA = await app.inject({ method: "GET", url: `/t/clientes/${b2cAId}`, headers: a });
    const b2bDetailA = await app.inject({ method: "GET", url: `/t/clientes-b2b/${b2bAId}`, headers: a });
    expect(b2cDetailA.statusCode).toBe(200);
    expect(b2bDetailA.statusCode).toBe(200);
    for (const body of [b2cDetailA.json(), b2bDetailA.json()]) {
      expect(body.notas).toBeUndefined();
      expect(body.direcciones).toBeUndefined();
      expect(body.telefonos).toBeUndefined();
      expect(body.emailPrincipal).toBeUndefined();
      expect(body.saldoMonedero).toBeUndefined();
      expect(body.direccionFacturacion).toBeUndefined();
      expect(body.direccionFiscal).toBeUndefined();
    }
    for (const path of [`/t/clientes/${b2cBId}`, `/t/clientes-b2b/${b2bBId}`]) {
      expect((await app.inject({ method: "GET", url: path, headers: a })).statusCode).toBe(404);
    }
    for (const path of [`/t/clientes/${b2cBId}`, `/t/clientes-b2b/${b2bBId}`]) {
      expect((await app.inject({ method: "GET", url: path, headers: b })).statusCode).toBe(200);
    }
    for (const path of [`/t/clientes/${b2cAId}`, `/t/clientes-b2b/${b2bAId}`]) {
      expect((await app.inject({ method: "GET", url: path, headers: b })).statusCode).toBe(404);
    }

    const [b2cAList, b2cBList, b2bAList, b2bBList] = await Promise.all([
      app.inject({ method: "GET", url: "/t/clientes", headers: a }),
      app.inject({ method: "GET", url: "/t/clientes", headers: b }),
      app.inject({ method: "GET", url: "/t/clientes-b2b", headers: a }),
      app.inject({ method: "GET", url: "/t/clientes-b2b", headers: b }),
    ]);
    expect(b2cAList.json().items.some((item: { id: string }) => item.id === b2cBId)).toBe(false);
    expect(b2cBList.json().items.some((item: { id: string }) => item.id === b2cAId)).toBe(false);
    expect(b2bAList.json().items.some((item: { id: string }) => item.id === b2bBId)).toBe(false);
    expect(b2bBList.json().items.some((item: { id: string }) => item.id === b2bAId)).toBe(false);
  });

  it("owner keeps tenant-wide customer visibility; operational B2C create assigns the creator", async () => {
    for (const path of [`/t/clientes/${b2cBId}`, `/t/clientes-b2b/${b2bBId}`]) {
      expect((await app.inject({ method: "GET", url: path, headers: auth(ownerToken) })).statusCode).toBe(200);
    }
    const created = await app.inject({
      method: "POST",
      url: "/t/clientes",
      headers: auth(cashierAToken),
      payload: { nombre: "Cliente creado por cajero A" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const customer = await getTenantClient(slug).cliente.findUniqueOrThrow({ where: { id: created.json().id } });
    expect(customer.vendedorAsignadoId).toBe(cashierAId);
    expect((await app.inject({ method: "GET", url: `/t/clientes/${customer.id}`, headers: auth(cashierAToken) })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/t/clientes/${customer.id}`, headers: auth(cashierBToken) })).statusCode).toBe(404);
  });

  it("restricted searches do not match hidden contact fields and read-only users cannot list B2B portal accounts", async () => {
    const cashierEmailSearch = await app.inject({ method: "GET", url: "/t/clientes?q=secret-a%40example.invalid", headers: auth(cashierAToken) });
    const accountantEmailSearch = await app.inject({ method: "GET", url: "/t/clientes?q=secret-a%40example.invalid", headers: auth(accountantAToken) });
    const accountantPhoneSearch = await app.inject({ method: "GET", url: "/t/clientes?q=5551111111", headers: auth(accountantAToken) });
    const cashierB2bEmailSearch = await app.inject({ method: "GET", url: "/t/clientes-b2b?q=b2b-secret-a%40example.invalid", headers: auth(cashierAToken) });
    expect(cashierEmailSearch.json().total).toBe(0);
    expect(accountantEmailSearch.json().total).toBe(0);
    expect(accountantPhoneSearch.json().total).toBe(0);
    expect(cashierB2bEmailSearch.json().total).toBe(0);
    expect((await app.inject({ method: "GET", url: `/t/clientes-b2b/${b2bAId}/usuarios`, headers: auth(cashierAToken) })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: `/t/clientes-b2b/${b2bAId}/usuarios`, headers: auth(accountantAToken) })).statusCode).toBe(403);
  });

  it("seller B2B detail omits credit, authorization notes and assignments to other sellers", async () => {
    const response = await app.inject({ method: "GET", url: `/t/clientes-b2b/${b2bAId}`, headers: auth(sellerAToken) });
    expect(response.statusCode, response.body).toBe(200);
    const detail = response.json();
    expect(detail.creditos).toBeUndefined();
    expect(detail.notas).toBeUndefined();
    expect(detail.requiereAprobacionInterna).toBeUndefined();
    expect(detail.montoAprobacionRequired).toBeUndefined();
    expect(detail.vendedoresAsignados.every((assignment: { usuarioId: string }) => assignment.usuarioId !== cashierAId)).toBe(true);
  });

  it("manager and warehouse are scoped to pickup, assignee and generated-sale branches", async () => {
    const list = await app.inject({ method: "GET", url: "/t/pedidos-ecommerce", headers: auth(managerAToken) });
    expect(list.statusCode, list.body).toBe(200);
    const ids = list.json().items.map((item: { id: string }) => item.id);
    expect(ids).toContain(branchAAssignedOrderId);
    expect(ids).toContain(branchASaleOrderId);
    expect(ids).not.toContain(branchBPickupOrderId);
    expect(ids).not.toContain(branchBAssignedOrderId);
    expect(ids).not.toContain(branchBSaleOrderId);
    const warehouseList = await app.inject({ method: "GET", url: "/t/pedidos-ecommerce", headers: auth(warehouseAToken) });
    expect(warehouseList.json().items.map((item: { id: string }) => item.id)).toContain(branchAAssignedOrderId);
    expect(warehouseList.json().items.map((item: { id: string }) => item.id)).not.toContain(branchBAssignedOrderId);

    const outsiders = await Promise.all([
      app.inject({ method: "GET", url: `/t/pedidos-ecommerce/${branchBPickupOrderId}`, headers: auth(managerAToken) }),
      app.inject({ method: "PATCH", url: `/t/pedidos-ecommerce/${branchBPickupOrderId}/asignar`, headers: auth(managerAToken), payload: { usuarioId: warehouseAId } }),
      app.inject({ method: "POST", url: `/t/pedidos-ecommerce/${branchBPickupOrderId}/transicionar`, headers: auth(managerAToken), payload: { nuevoEstado: "preparando" } }),
      app.inject({ method: "POST", url: `/t/pedidos-ecommerce/${branchBPickupOrderId}/pago-recibido`, headers: auth(managerAToken), payload: { metodo: "efectivo" } }),
      app.inject({ method: "GET", url: `/t/pedidos-ecommerce/${branchBPickupOrderId}/mensajes`, headers: auth(managerAToken) }),
      app.inject({ method: "POST", url: `/t/pedidos-ecommerce/${branchBPickupOrderId}/mensajes`, headers: auth(managerAToken), payload: { cuerpo: "No debe enviarse" } }),
    ]);
    expect(outsiders.map((response) => response.statusCode)).toEqual([404, 404, 404, 404, 404, 404]);
    expect((await app.inject({ method: "GET", url: `/t/pedidos-ecommerce/${branchBPickupOrderId}`, headers: auth(ownerToken) })).statusCode).toBe(200);

    const assignables = await app.inject({ method: "GET", url: "/t/pedidos-ecommerce/asignables", headers: auth(managerAToken) });
    const assignableIds = assignables.json().map((item: { id: string }) => item.id);
    expect(assignableIds).toContain(warehouseAId);
    expect(assignableIds).not.toContain(warehouseBId);
    expect((await app.inject({ method: "GET", url: "/t/wishlists", headers: auth(cashierAToken) })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/t/wishlists", headers: auth(ownerToken) })).statusCode).toBe(200);
  });

  it("rejects sale and preview attempts to attach a client from another branch", async () => {
    const salePayload = {
      sucursalId: branchAId,
      clienteId: b2cBId,
      lineas: [{ varianteId: "not-used-after-scope-rejection", cantidad: "1" }],
      pagos: [{ metodo: "efectivo", monto: "1" }],
    };
    const previewPayload = {
      sucursalId: branchAId,
      clienteB2bId: b2bBId,
      lineas: [{ varianteId: "not-used-after-scope-rejection", cantidad: "1" }],
    };
    for (const { token, status } of [
      { token: cashierAToken, status: 404 },
      { token: sellerAToken, status: 404 },
      { token: accountantAToken, status: 403 }, // no VENTAS_CREAR capability
    ]) {
      const venta = await app.inject({ method: "POST", url: "/t/ventas", headers: auth(token), payload: salePayload });
      const preview = await app.inject({ method: "POST", url: "/t/ventas/preview", headers: auth(token), payload: previewPayload });
      expect(venta.statusCode).toBe(status);
      expect(preview.statusCode).toBe(status);
    }
  });

  it("revoking a user's branch also revokes direct B2C and B2B customer assignments", async () => {
    const db = getTenantClient(slug);
    await db.usuarioSucursal.deleteMany({ where: { usuarioId: cashierAId, sucursalId: branchAId } });
    expect((await app.inject({ method: "GET", url: `/t/clientes/${b2cAId}`, headers: auth(cashierAToken) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/t/clientes-b2b/${b2bAId}`, headers: auth(cashierAToken) })).statusCode).toBe(404);
  });

  it("seller loses directly assigned B2C access when all assigned branches are revoked", async () => {
    expect((await app.inject({ method: "GET", url: `/t/clientes/${sellerB2cId}`, headers: auth(sellerAToken) })).statusCode).toBe(200);
    await getTenantClient(slug).usuarioSucursal.deleteMany({ where: { usuarioId: sellerAId, sucursalId: branchAId } });
    expect((await app.inject({ method: "GET", url: `/t/clientes/${sellerB2cId}`, headers: auth(sellerAToken) })).statusCode).toBe(404);
    const sale = await app.inject({
      method: "POST",
      url: "/t/ventas",
      headers: auth(sellerAToken),
      payload: {
        sucursalId: branchAId,
        clienteId: sellerB2cId,
        lineas: [{ varianteId: "not-used-after-branch-rejection", cantidad: "1" }],
        pagos: [{ metodo: "efectivo", monto: "1" }],
      },
    });
    const preview = await app.inject({
      method: "POST",
      url: "/t/ventas/preview",
      headers: auth(sellerAToken),
      payload: {
        sucursalId: branchAId,
        clienteId: sellerB2cId,
        lineas: [{ varianteId: "not-used-after-branch-rejection", cantidad: "1" }],
      },
    });
    expect(sale.statusCode).toBe(403);
    expect(preview.statusCode).toBe(403);
  });
});
