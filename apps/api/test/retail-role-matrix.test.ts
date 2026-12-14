import { getTenantClient } from "@gaespos/db";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TIENDA_WEB_EMAIL } from "../src/modules/storefront/tienda-web.js";
import { buildTestApp, createTenantUser, createTestTenant, loginTenantUser } from "./helpers.js";

const slug = "test-retail-role-matrix";
const roles = ["dueno", "gerente", "cajero", "vendedor", "almacen", "contador_interno"] as const;
type Role = (typeof roles)[number];
let app: FastifyInstance;
let internalUserId: string;
const users = {} as Record<Role, { id: string; token: string }>;
const auth = (role: Role) => ({ authorization: `Bearer ${users[role].token}` });
beforeAll(async () => {
  app = await buildTestApp();
  await createTestTenant(slug);
  for (const role of roles) {
    const email = `${role}-matrix@example.invalid`;
    const user = await createTenantUser(slug, {
      email,
      password: "RoleMatrixQA!2026",
      rolCodigo: role,
    });
    const session = await loginTenantUser(app, slug, email, "RoleMatrixQA!2026");
    users[role] = { id: user.id, token: session.accessToken };
  }
  internalUserId = (
    await getTenantClient(slug).usuario.create({
      data: {
        email: TIENDA_WEB_EMAIL,
        nombre: "QA Internal",
        passwordHash: "unused-test-hash",
        tipoUsuario: "empleado",
      },
    })
  ).id;
});
afterAll(async () => {
  await app?.close();
});
describe("retail users: least privilege and immediate revocation", () => {
  it.each(roles)("%s can read only its functional areas", async (role) => {
    const manager = role === "dueno" || role === "gerente";
    const cases: [string, boolean][] = [
      ["/t/productos", true],
      ["/t/inventario", role !== "contador_interno"],
      ["/t/usuarios", manager],
      ["/t/roles", role === "dueno"],
      ["/t/ecommerce/config", role === "dueno"],
      ["/t/reportes/resumen", manager || role === "contador_interno"],
      ["/billing/me", role === "dueno"],
    ];
    for (const [url, allowed] of cases) {
      const res = await app.inject({ method: "GET", url, headers: auth(role) });
      expect(res.statusCode, `${role} ${url}: ${res.body}`).toBe(
        allowed ? 200 : url.startsWith("/billing/") ? 401 : 403,
      );
    }
    expect(
      (await app.inject({ method: "GET", url: "/admin/tenants", headers: auth(role) })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/cliente-portal/me", headers: auth(role) }))
        .statusCode,
    ).toBe(401);
  });
  it.each(roles)("%s can create products only when its job requires it", async (role) => {
    const res = await app.inject({
      method: "POST",
      url: "/t/productos",
      headers: auth(role),
      payload: {
        nombre: `QA ${role}`,
        skuPadre: `MATRIX-${role}`,
        precioBase: "10",
        aplicaIva: false,
      },
    });
    expect(res.statusCode, res.body).toBe(
      ["dueno", "gerente", "almacen"].includes(role) ? 201 : 403,
    );
  });
  it.each(["gerente", "contador_interno"] as const)(
    "%s can read fiscal issuer details without receiving secrets or write access",
    async (role) => {
      const client = getTenantClient(slug);
      await client.cfdiConfig.upsert({
        where: { rfcEmisor: "EKU9003173C9" },
        update: {},
        create: {
          rfcEmisor: "EKU9003173C9",
          razonSocialEmisor: "QA Fiscal",
          regimenFiscalSat: "601",
          codigoPostalEmisor: "06000",
          lugarExpedicion: "06000",
          facturamaApiKey: "stub-private-fiscal-qa",
        },
      });
      const read = await app.inject({ method: "GET", url: "/t/cfdis/config", headers: auth(role) });
      expect(read.statusCode, read.body).toBe(200);
      expect(read.json().rfcEmisor).toBe("EKU9003173C9");
      expect(read.json().facturamaApiKeyConfigured).toBe(true);
      expect(read.json().facturamaApiKey).toBeUndefined();
      expect(read.body).not.toContain("stub-private-fiscal-qa");
      const write = await app.inject({
        method: "PUT",
        url: "/t/cfdis/config",
        headers: auth(role),
        payload: {},
      });
      expect(write.statusCode).toBe(403);
    },
  );
  it.each(roles)("%s receives only operational branch and fulfillment choices", async (role) => {
    const branches = await app.inject({
      method: "GET",
      url: "/t/sucursales/opciones",
      headers: auth(role),
    });
    expect(branches.statusCode, branches.body).toBe(200);
    expect(branches.json().length).toBeGreaterThan(0);
    expect(Object.keys(branches.json()[0]).sort()).toEqual(["codigo", "id", "isDefault", "nombre"]);
    if (["almacen", "contador_interno"].includes(role)) {
      expect(
        (await app.inject({ method: "GET", url: "/t/sucursales", headers: auth(role) })).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/t/sucursales/${branches.json()[0].id}`,
            headers: auth(role),
          })
        ).statusCode,
      ).toBe(403);
    }
    const workers = await app.inject({
      method: "GET",
      url: "/t/pedidos-ecommerce/asignables",
      headers: auth(role),
    });
    const allowed = ["dueno", "gerente", "almacen"].includes(role);
    expect(workers.statusCode, workers.body).toBe(allowed ? 200 : 403);
    if (allowed) {
      expect(workers.json().length).toBeGreaterThan(0);
      for (const worker of workers.json()) {
        expect(Object.keys(worker).sort()).toEqual(["id", "nombre"]);
        expect(worker.id).not.toBe(internalUserId);
      }
    }
  });
  it("internal storefront accounts cannot be assigned fulfillment work", async () => {
    const client = getTenantClient(slug);
    const order = await client.pedidoEcommerce.create({
      data: {
        folioPublico: "QA-MATRIX-INTERNAL",
        emailComprador: "qa@example.invalid",
        subtotal: "0",
        total: "0",
        metodoEnvio: "click_collect",
      },
    });
    const response = await app.inject({
      method: "PATCH",
      url: `/t/pedidos-ecommerce/${order.id}/asignar`,
      headers: auth("dueno"),
      payload: { usuarioId: internalUserId },
    });
    expect(response.statusCode, response.body).toBe(422);
    expect(
      (await client.pedidoEcommerce.findUniqueOrThrow({ where: { id: order.id } })).asignadoAId,
    ).toBeNull();
  });
  it("manager cannot grant itself owner or reset the owner's password", async () => {
    const client = getTenantClient(slug);
    const ownerRole = await client.rol.findUniqueOrThrow({ where: { codigo: "dueno" } });
    const grant = await app.inject({
      method: "POST",
      url: `/t/usuarios/${users.gerente.id}/roles`,
      headers: auth("gerente"),
      payload: { rolId: ownerRole.id },
    });
    expect(grant.statusCode).toBe(403);
    const reset = await app.inject({
      method: "POST",
      url: `/t/usuarios/${users.dueno.id}/reset-password`,
      headers: auth("gerente"),
      payload: { newPassword: "CannotResetOwner!2026" },
    });
    expect(reset.statusCode, reset.body).toBe(403);
  });
  it("an owner grant and its revocation apply to the cashier's existing session", async () => {
    const role = await app.inject({
      method: "POST",
      url: "/t/roles",
      headers: auth("dueno"),
      payload: {
        codigo: "qa-report-grant",
        nombre: "QA permiso adicional",
        permisos: ["reportes.ventas"],
      },
    });
    expect(role.statusCode, role.body).toBe(201);
    const roleId = role.json().id;
    const grant = await app.inject({
      method: "POST",
      url: `/t/usuarios/${users.cajero.id}/roles`,
      headers: auth("dueno"),
      payload: { rolId: roleId },
    });
    expect(grant.statusCode, grant.body).toBe(204);
    expect(
      (await app.inject({ method: "GET", url: "/t/reportes/resumen", headers: auth("cajero") }))
        .statusCode,
    ).toBe(200);
    const revoke = await app.inject({
      method: "DELETE",
      url: `/t/usuarios/${users.cajero.id}/roles/${roleId}`,
      headers: auth("dueno"),
    });
    expect(revoke.statusCode).toBe(204);
    expect(
      (await app.inject({ method: "GET", url: "/t/reportes/resumen", headers: auth("cajero") }))
        .statusCode,
    ).toBe(403);
  });
  it("archiving a custom role removes its permissions from live sessions and new logins", async () => {
    const client = getTenantClient(slug);
    const created = await app.inject({
      method: "POST",
      url: "/t/roles",
      headers: auth("dueno"),
      payload: {
        codigo: "qa-archived-report",
        nombre: "QA archived report",
        permisos: ["reportes.ventas"],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const roleId = created.json().id;
    const granted = await app.inject({
      method: "POST",
      url: `/t/usuarios/${users.cajero.id}/roles`,
      headers: auth("dueno"),
      payload: { rolId: roleId },
    });
    expect(granted.statusCode).toBe(204);
    const reports = () =>
      app.inject({ method: "GET", url: "/t/reportes/resumen", headers: auth("cajero") });
    try {
      expect((await reports()).statusCode).toBe(200);
      const archived = await app.inject({
        method: "DELETE",
        url: `/t/roles/${roleId}`,
        headers: auth("dueno"),
      });
      expect(archived.statusCode).toBe(200);
      expect((await reports()).statusCode).toBe(403);
      const me = await app.inject({
        method: "GET",
        url: "/auth/tenant/me",
        headers: auth("cajero"),
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().roleCodes).not.toContain("qa-archived-report");
      expect(me.json().permissions).not.toContain("reportes.ventas");
      const login = await app.inject({
        method: "POST",
        url: "/auth/tenant/login",
        payload: {
          tenantSlug: slug,
          email: "cajero-matrix@example.invalid",
          password: "RoleMatrixQA!2026",
        },
      });
      expect(login.statusCode).toBe(200);
      expect(login.json().user.roleCodes).not.toContain("qa-archived-report");
      expect(login.json().user.permissions).not.toContain("reportes.ventas");
      const restored = await app.inject({
        method: "PATCH",
        url: `/t/roles/${roleId}`,
        headers: auth("dueno"),
        payload: { isActive: true },
      });
      expect(restored.statusCode).toBe(200);
      expect((await reports()).statusCode).toBe(200);
    } finally {
      await client.usuarioRol.deleteMany({ where: { usuarioId: users.cajero.id, rolId: roleId } });
      await client.rol.delete({ where: { id: roleId } });
    }
  });
  it("deactivating an employee invalidates its already-issued access token", async () => {
    const client = getTenantClient(slug);
    await client.usuario.update({ where: { id: users.vendedor.id }, data: { isActive: false } });
    try {
      expect(
        (await app.inject({ method: "GET", url: "/t/productos", headers: auth("vendedor") }))
          .statusCode,
      ).toBe(401);
    } finally {
      await client.usuario.update({ where: { id: users.vendedor.id }, data: { isActive: true } });
    }
  });
});
