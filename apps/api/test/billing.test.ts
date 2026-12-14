import { getTenantClient, masterPrisma } from "@gaespos/db";
import { MockEmailProvider } from "@gaespos/email";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearMockChargeFailures, setMockChargeFailures } from "../src/modules/billing/service.js";
import { buildTestApp, loginAdmin } from "./helpers.js";

const SLUG = `test-saas-${Math.floor(Date.now() / 1000).toString(36)}`;
const ADMIN_CREATED_SLUG = `${SLUG}-internal`;
const ADMIN_TENANT_EMAIL = "owner@saas-test.local";
const ADMIN_TENANT_PASSWORD = "TenantAdmin!2026";
const COUPON_CODE = `TEST20-${SLUG}`;

let app: FastifyInstance;
let gaesAdminToken: string;
let tenantId: string;
let adminTenantToken: string;
let subscriptionId: string;
let pmId: string;
const verificationEmail = new MockEmailProvider();
let verificationToken = "";
let genericResendResponse: unknown;
let emailCountAfterLastResend = 0;

function auth(t: string) {
  return { authorization: `Bearer ${t}` };
}

async function cleanup(): Promise<void> {
  const tenant = await masterPrisma.tenant.findUnique({ where: { slug: SLUG } });
  if (tenant) {
    await masterPrisma.invoicePayment.deleteMany({
      where: { invoice: { tenantId: tenant.id } },
    });
    await masterPrisma.invoiceItem.deleteMany({
      where: { invoice: { tenantId: tenant.id } },
    });
    await masterPrisma.invoice.deleteMany({ where: { tenantId: tenant.id } });
    await masterPrisma.couponRedemption.deleteMany({ where: { tenantId: tenant.id } });
    await masterPrisma.subscription.deleteMany({ where: { tenantId: tenant.id } });
    await masterPrisma.paymentMethod.deleteMany({ where: { tenantId: tenant.id } });
    await masterPrisma.tenantSettingsMaster.deleteMany({ where: { tenantId: tenant.id } });
    await masterPrisma.tenantOwnerEmailVerification.deleteMany({ where: { tenantId: tenant.id } });
    await masterPrisma.tenantUserAdmin.deleteMany({ where: { tenantId: tenant.id } });
  }
  await masterPrisma.tenant.deleteMany({ where: { slug: ADMIN_CREATED_SLUG } });
  await masterPrisma.coupon.deleteMany({ where: { code: COUPON_CODE } });
}

beforeAll(async () => {
  app = await buildTestApp({}, { emailProviderFactory: () => verificationEmail });
  gaesAdminToken = (await loginAdmin(app)).accessToken;
  await cleanup();
});

afterAll(async () => {
  await cleanup();
  if (app) await app.close();
});

beforeEach(() => {
  clearMockChargeFailures();
});

describe("signup público + auth admin tenant", () => {
  it("crea tenant pendiente y envía confirmación sin entregar sesión", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: {
        slug: SLUG,
        name: "SaaS Test",
        legalName: "SaaS Test S.A. de C.V.",
        vertical: "retail_mayoreo",
        currency: "MXN",
        planCode: "starter",
        billingEmail: "billing@saas-test.local",
        adminEmail: ADMIN_TENANT_EMAIL,
        adminPassword: ADMIN_TENANT_PASSWORD,
        adminName: "Dueña Test",
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      verificationRequired: boolean;
      emailSent: boolean;
      tenant: { id: string; status: string; trialEndsAt: string | null };
      subscription: { id: string; status: string; trialEnd: string | null };
    };
    expect(body.verificationRequired).toBe(true);
    expect(body.emailSent).toBe(true);
    expect(body).not.toHaveProperty("accessToken");
    expect(body.tenant.status).toBe("trial");
    expect(body.subscription.status).toBe("trialing");
    expect(body.tenant.trialEndsAt).toBeNull();
    expect(body.subscription.trialEnd).toBeNull();
    tenantId = body.tenant.id;
    subscriptionId = body.subscription.id;
    const email = verificationEmail.enviados.at(-1);
    expect(email?.para).toBe(ADMIN_TENANT_EMAIL);
    expect(email?.html).toContain("https://app.angaes.com/#verificarCorreo=");
    expect(email?.html).not.toContain("localhost:3000");
    const encodedToken = email?.html.match(/verificarCorreo=([^&"]+)/)?.[1];
    expect(encodedToken).toBeTruthy();
    verificationToken = decodeURIComponent(encodedToken as string);
    const storedVerification = await masterPrisma.tenantOwnerEmailVerification.findUniqueOrThrow({
      where: { tenantId },
    });
    expect(storedVerification.tokenHash).not.toBe(verificationToken);
    expect(JSON.stringify(body)).not.toContain(verificationToken);
    const owner = await getTenantClient(SLUG).usuario.findUniqueOrThrow({
      where: { email: ADMIN_TENANT_EMAIL },
    });
    expect(owner.isActive).toBe(false);
    const unverifiedLogin = await app.inject({
      method: "POST",
      url: "/auth/tenant/login",
      payload: { tenantSlug: SLUG, email: ADMIN_TENANT_EMAIL, password: ADMIN_TENANT_PASSWORD },
    });
    expect(unverifiedLogin.statusCode).toBe(401);
    const unverifiedBillingLogin = await app.inject({
      method: "POST",
      url: "/auth/admin-tenant/login",
      payload: { tenantSlug: SLUG, email: ADMIN_TENANT_EMAIL, password: ADMIN_TENANT_PASSWORD },
    });
    expect(unverifiedBillingLogin.statusCode).toBe(401);
  });

  it("signup con slug duplicado → 409", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/auth/signup",
      payload: {
        slug: SLUG,
        name: "Duplicado",
        vertical: "otro",
        planCode: "starter",
        billingEmail: "dup@x.com",
        adminEmail: "dup-admin@x.com",
        adminPassword: "Password!2026",
        adminName: "Dup",
      },
    });
    expect(res.statusCode).toBe(409);
  });

  it("reenviar invalida el enlace anterior y los enlaces expirados se rechazan", async () => {
    const firstToken = verificationToken;
    const [resend, concurrentResend] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/auth/signup/resend-verification",
        remoteAddress: "198.51.100.1",
        payload: { tenantSlug: SLUG, email: ADMIN_TENANT_EMAIL },
      }),
      app.inject({
        method: "POST",
        url: "/auth/signup/resend-verification",
        remoteAddress: "198.51.100.7",
        payload: { tenantSlug: SLUG, email: ADMIN_TENANT_EMAIL },
      }),
    ]);
    expect(resend.statusCode).toBe(200);
    const generic = resend.json();
    expect(concurrentResend.json()).toEqual(generic);
    expect(verificationEmail.enviados).toHaveLength(2);
    const emailCountAfterValidResend = verificationEmail.enviados.length;
    genericResendResponse = generic;
    const verificationAfterResend =
      await masterPrisma.tenantOwnerEmailVerification.findUniqueOrThrow({
        where: { tenantId },
      });
    const requestDuringCooldown = await app.inject({
      method: "POST",
      url: "/auth/signup/resend-verification",
      remoteAddress: "198.51.100.2",
      payload: { tenantSlug: SLUG, email: ADMIN_TENANT_EMAIL },
    });
    expect(requestDuringCooldown.json()).toEqual(generic);
    expect(verificationEmail.enviados).toHaveLength(emailCountAfterValidResend);
    const unchangedDuringCooldown =
      await masterPrisma.tenantOwnerEmailVerification.findUniqueOrThrow({
        where: { tenantId },
      });
    expect(unchangedDuringCooldown.tokenHash).toBe(verificationAfterResend.tokenHash);
    const unknownResend = await app.inject({
      method: "POST",
      url: "/auth/signup/resend-verification",
      remoteAddress: "198.51.100.3",
      payload: { tenantSlug: SLUG, email: "unknown@saas-test.local" },
    });
    expect(unknownResend.json()).toEqual(generic);
    expect(verificationEmail.enviados).toHaveLength(emailCountAfterValidResend);
    const encodedToken = verificationEmail.enviados
      .at(-1)
      ?.html.match(/verificarCorreo=([^&"]+)/)?.[1];
    expect(encodedToken).toBeTruthy();
    const refreshedToken = decodeURIComponent(encodedToken as string);
    expect(refreshedToken).not.toBe(firstToken);

    const oldLink = await app.inject({
      method: "POST",
      url: "/auth/signup/verify-email",
      payload: { token: firstToken },
    });
    expect(oldLink.statusCode).toBe(400);

    await masterPrisma.tenantOwnerEmailVerification.update({
      where: { tenantId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expiredLink = await app.inject({
      method: "POST",
      url: "/auth/signup/verify-email",
      payload: { token: refreshedToken },
    });
    expect(expiredLink.statusCode).toBe(400);

    await masterPrisma.tenantOwnerEmailVerification.update({
      where: { tenantId },
      data: { resendLastSentAt: new Date(Date.now() - 2 * 60_000) },
    });
    await app.inject({
      method: "POST",
      url: "/auth/signup/resend-verification",
      remoteAddress: "198.51.100.4",
      payload: { tenantSlug: SLUG, email: ADMIN_TENANT_EMAIL },
    });
    const newestEncoded = verificationEmail.enviados
      .at(-1)
      ?.html.match(/verificarCorreo=([^&"]+)/)?.[1];
    expect(newestEncoded).toBeTruthy();
    verificationToken = decodeURIComponent(newestEncoded as string);
    emailCountAfterLastResend = verificationEmail.enviados.length;

    // Exhaust the account's persistent daily budget, even though calls can
    // originate from different IPs (the API-level limit is not the only guard).
    await masterPrisma.tenantOwnerEmailVerification.update({
      where: { tenantId },
      data: { resendCount: 4, resendLastSentAt: new Date(Date.now() - 2 * 60_000) },
    });
    const lastAllowedResend = await app.inject({
      method: "POST",
      url: "/auth/signup/resend-verification",
      remoteAddress: "198.51.100.5",
      payload: { tenantSlug: SLUG, email: ADMIN_TENANT_EMAIL },
    });
    expect(lastAllowedResend.json()).toEqual(generic);
    emailCountAfterLastResend = verificationEmail.enviados.length;
    const tokenAtLimit = await masterPrisma.tenantOwnerEmailVerification.findUniqueOrThrow({
      where: { tenantId },
    });
    await masterPrisma.tenantOwnerEmailVerification.update({
      where: { tenantId },
      data: { resendLastSentAt: new Date(Date.now() - 2 * 60_000) },
    });
    const overLimitResend = await app.inject({
      method: "POST",
      url: "/auth/signup/resend-verification",
      remoteAddress: "198.51.100.6",
      payload: { tenantSlug: SLUG, email: ADMIN_TENANT_EMAIL },
    });
    expect(overLimitResend.json()).toEqual(generic);
    expect(verificationEmail.enviados).toHaveLength(emailCountAfterLastResend);
    const unchangedAtLimit = await masterPrisma.tenantOwnerEmailVerification.findUniqueOrThrow({
      where: { tenantId },
    });
    expect(unchangedAtLimit.tokenHash).toBe(tokenAtLimit.tokenHash);
    expect(unchangedAtLimit.resendCount).toBe(5);
    const currentEncoded = verificationEmail.enviados
      .at(-1)
      ?.html.match(/verificarCorreo=([^&"]+)/)?.[1];
    expect(currentEncoded).toBeTruthy();
    verificationToken = decodeURIComponent(currentEncoded as string);
  });

  it("confirma correo una sola vez y activa al dueño sin entregar sesión", async () => {
    // Simulate a worker/process interruption after proof was claimed but before
    // the tenant schema owner was activated. The same token must resume safely.
    await masterPrisma.tenantOwnerEmailVerification.update({
      where: { tenantId },
      data: { verifiedAt: new Date() },
    });
    const verified = await app.inject({
      method: "POST",
      url: "/auth/signup/verify-email",
      payload: { token: verificationToken },
    });
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.json()).toMatchObject({ verified: true });
    expect(verified.json()).not.toHaveProperty("accessToken");

    const owner = await getTenantClient(SLUG).usuario.findUniqueOrThrow({
      where: { email: ADMIN_TENANT_EMAIL },
    });
    expect(owner.isActive).toBe(true);
    const activatedTenant = await masterPrisma.tenant.findUniqueOrThrow({
      where: { id: tenantId },
    });
    const activatedSubscription = await masterPrisma.subscription.findUniqueOrThrow({
      where: { id: subscriptionId },
    });
    expect(activatedTenant.trialEndsAt?.getTime()).toBeGreaterThan(
      Date.now() + 13 * 24 * 60 * 60 * 1000,
    );
    expect(activatedSubscription.trialStart).toBeTruthy();
    expect(activatedSubscription.trialEnd).toEqual(activatedTenant.trialEndsAt);
    const duplicate = await app.inject({
      method: "POST",
      url: "/auth/signup/verify-email",
      payload: { token: verificationToken },
    });
    expect(duplicate.statusCode).toBe(400);

    const verifiedResend = await app.inject({
      method: "POST",
      url: "/auth/signup/resend-verification",
      payload: { tenantSlug: SLUG, email: ADMIN_TENANT_EMAIL },
    });
    expect(verifiedResend.json()).toEqual(genericResendResponse);
    expect(verificationEmail.enviados).toHaveLength(emailCountAfterLastResend);

    const tenantLogin = await app.inject({
      method: "POST",
      url: "/auth/tenant/login",
      payload: { tenantSlug: SLUG, email: ADMIN_TENANT_EMAIL, password: ADMIN_TENANT_PASSWORD },
    });
    expect(tenantLogin.statusCode).toBe(200);
  });

  it("login admin tenant con credenciales válidas", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/auth/admin-tenant/login",
      payload: {
        tenantSlug: SLUG,
        email: ADMIN_TENANT_EMAIL,
        password: ADMIN_TENANT_PASSWORD,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { accessToken: string; admin: { tenantId: string } };
    expect(body.admin.tenantId).toBe(tenantId);
    adminTenantToken = body.accessToken;
  });

  it("GET /billing/me devuelve contexto del tenant + suscripción + features", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/billing/me",
      headers: auth(adminTenantToken),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      tenant: { plan: { features: Array<{ featureKey: string }> } };
      subscription: { status: string };
    };
    expect(body.subscription.status).toBe("trialing");
    expect(body.tenant.plan.features.some((f) => f.featureKey === "pos_basico")).toBe(true);
  });

  it("alta desde superadmin sigue activa y no exige confirmación interactiva", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/admin/tenants",
      headers: auth(gaesAdminToken),
      payload: {
        slug: ADMIN_CREATED_SLUG,
        name: "Alta interna QA",
        planCode: "starter",
        ownerEmail: "internal-owner@saas-test.local",
        ownerPassword: "InternalOwner!2026",
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const tenant = await masterPrisma.tenant.findUniqueOrThrow({
      where: { slug: ADMIN_CREATED_SLUG },
    });
    expect(
      await masterPrisma.tenantOwnerEmailVerification.findUnique({
        where: { tenantId: tenant.id },
      }),
    ).toBeNull();
    const owner = await getTenantClient(ADMIN_CREATED_SLUG).usuario.findUniqueOrThrow({
      where: { email: "internal-owner@saas-test.local" },
    });
    expect(owner.isActive).toBe(true);
    expect(owner.passwordHash).not.toBe("");
    const ownerLogin = await app.inject({
      method: "POST",
      url: "/auth/tenant/login",
      payload: {
        tenantSlug: ADMIN_CREATED_SLUG,
        email: "internal-owner@saas-test.local",
        password: "InternalOwner!2026",
      },
    });
    expect(ownerLogin.statusCode).toBe(200);
    const billingLogin = await app.inject({
      method: "POST",
      url: "/auth/admin-tenant/login",
      payload: {
        tenantSlug: ADMIN_CREATED_SLUG,
        email: "internal-owner@saas-test.local",
        password: "InternalOwner!2026",
      },
    });
    expect(billingLogin.statusCode).toBe(200);
  });
});

describe("payment methods + cupón + cambio de plan", () => {
  it("agrega payment method (default)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/billing/payment-methods",
      headers: auth(adminTenantToken),
      payload: {
        type: "card",
        setDefault: true,
        last4: "4242",
        brand: "visa",
        expMonth: 12,
        expYear: 2030,
      },
    });
    expect(res.statusCode).toBe(201);
    pmId = (res.json() as { id: string }).id;
  });

  it("aplica un cupón válido a la suscripción", async () => {
    await masterPrisma.coupon.create({
      data: {
        code: COUPON_CODE,
        name: "Test 20%",
        discountType: "percent",
        discountValue: 20,
        duration: "once",
        isActive: true,
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/billing/subscription/coupon",
      headers: auth(adminTenantToken),
      payload: { code: COUPON_CODE },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { applied: boolean }).applied).toBe(true);
  });

  it("upgrade starter→pro (growth) genera invoice prorrateada", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/billing/subscription/change-plan",
      headers: auth(adminTenantToken),
      payload: { planCode: "growth" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { invoiceId: string; amount: number };
    expect(body.invoiceId).toBeTruthy();
    expect(body.amount).toBeGreaterThan(0);
  });

  it("downgrade explícitamente rechazado V1 (400)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/billing/subscription/change-plan",
      headers: auth(adminTenantToken),
      payload: { planCode: "starter" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("trial → conversión a paid", () => {
  it("fuerzo vencimiento del trial y corro la conversión", async () => {
    await masterPrisma.subscription.update({
      where: { id: subscriptionId },
      data: {
        trialEnd: new Date(Date.now() - 60_000),
        currentPeriodEnd: new Date(Date.now() - 60_000),
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/admin/billing/run-trial-conversions",
      headers: auth(gaesAdminToken),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { procesados: number; cobrados: number; fallidos: number };
    expect(body.cobrados).toBeGreaterThanOrEqual(1);

    const sub = await masterPrisma.subscription.findUnique({ where: { id: subscriptionId } });
    expect(sub?.status).toBe("active");
    const ten = await masterPrisma.tenant.findUnique({ where: { id: tenantId } });
    expect(ten?.status).toBe("active");
  });

  it("la invoice del ciclo quedó paid con cfdiUuid mock", async () => {
    const invs = await app.inject({
      method: "GET",
      url: "/billing/invoices",
      headers: auth(adminTenantToken),
    });
    const list = invs.json() as Array<{ status: string; cfdiUuid: string | null }>;
    const ciclo = list.find((i) => i.status === "paid" && i.cfdiUuid?.startsWith("cfdi-mock-"));
    expect(ciclo).toBeTruthy();
  });
});

describe("webhook mock de pago externo", () => {
  let invoiceId: string;

  it("genera una invoice open vía cambio de plan y la confirma por webhook", async () => {
    const upgrade = await app.inject({
      method: "POST",
      url: "/billing/subscription/change-plan",
      headers: auth(adminTenantToken),
      payload: { planCode: "scale" },
    });
    invoiceId = (upgrade.json() as { invoiceId: string }).invoiceId;

    const wh = await app.inject({
      method: "POST",
      url: "/billing/webhook",
      payload: { invoiceId },
    });
    expect(wh.statusCode).toBe(200);
    const body = wh.json() as { paid: boolean; cfdiUuid: string };
    expect(body.paid).toBe(true);
    expect(body.cfdiUuid).toMatch(/^cfdi-mock-/);
  });
});

describe("dunning — 3 intentos fallidos → suspended", () => {
  it("genera invoice forzando fallos del cobro y corre dunning hasta suspender", async () => {
    // crear invoice ficticia vencida
    const inv = await masterPrisma.invoice.create({
      data: {
        tenantId,
        subscriptionId,
        invoiceNumber: `INV-DUNN-${Date.now()}`,
        status: "open",
        subtotal: 79900,
        total: 79900,
        currency: "MXN",
        dueDate: new Date(Date.now() - 86400000), // ayer
        items: {
          create: { description: "Suscripción Pro", quantity: 1, unitAmount: 79900, amount: 79900 },
        },
      },
    });

    // forzar 5 fallos en el payment method (más que los 3 reintentos)
    setMockChargeFailures(pmId, 5);

    // intento 1
    let res = await app.inject({
      method: "POST",
      url: "/admin/billing/run-dunning",
      headers: auth(gaesAdminToken),
    });
    expect(res.statusCode).toBe(200);
    let upd = await masterPrisma.invoice.findUnique({ where: { id: inv.id } });
    expect(upd?.attempts).toBe(1);
    expect(upd?.status).toBe("open");

    // adelantar nextRetryAt para que el siguiente ciclo lo procese
    await masterPrisma.invoice.update({
      where: { id: inv.id },
      data: { nextRetryAt: new Date(Date.now() - 1000) },
    });
    res = await app.inject({
      method: "POST",
      url: "/admin/billing/run-dunning",
      headers: auth(gaesAdminToken),
    });
    upd = await masterPrisma.invoice.findUnique({ where: { id: inv.id } });
    expect(upd?.attempts).toBe(2);

    await masterPrisma.invoice.update({
      where: { id: inv.id },
      data: { nextRetryAt: new Date(Date.now() - 1000) },
    });
    res = await app.inject({
      method: "POST",
      url: "/admin/billing/run-dunning",
      headers: auth(gaesAdminToken),
    });
    upd = await masterPrisma.invoice.findUnique({ where: { id: inv.id } });
    expect(upd?.attempts).toBe(3);
    // tras 3 intentos fallidos → suspend
    expect(upd?.status).toBe("uncollectible");

    const sub = await masterPrisma.subscription.findUnique({ where: { id: subscriptionId } });
    expect(sub?.status).toBe("unpaid");
    const ten = await masterPrisma.tenant.findUnique({ where: { id: tenantId } });
    expect(ten?.status).toBe("suspended");
  });
});
