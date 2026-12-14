import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  aplicarCupon,
  calcularProrrateo,
  formatInvoiceNumber,
  siguienteDunning,
  siguientePeriodo,
} from "@gaespos/billing";
import {
  type Invoice,
  type MasterPrismaClient,
  type Subscription,
  type Tenant,
  type TenantUserAdmin,
  getTenantClient,
  onboardTenant,
  seedTenantDefaults,
} from "@gaespos/db";
import { hash as argon2Hash, verify as argon2Verify } from "@node-rs/argon2";
import { burnPasswordTiming } from "../../lib/password-timing.js";
import { confirmarPagoStripe } from "./stripe-confirmation.js";
import { stripeBilling } from "./stripe.js";

export class BillingError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "BillingError";
  }
}

const TRIAL_DAYS = 14;
const OWNER_EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const OWNER_EMAIL_RESEND_WINDOW_MS = 24 * 60 * 60 * 1000;
const OWNER_EMAIL_RESEND_COOLDOWN_MS = 60 * 1000;
const OWNER_EMAIL_RESEND_MAX_PER_WINDOW = 5;
function mockBillingAllowed(): boolean {
  return (
    ["test", "development"].includes(process.env.NODE_ENV ?? "") &&
    process.env.PAGOS_ALLOW_MOCK === "true"
  );
}

function daysFromNow(d: number): Date {
  return new Date(Date.now() + d * 24 * 60 * 60 * 1000);
}

// ─────────────────────────────────────────────────────────────────────────────
// Mock charge — orquesta el "cobro" al payment method. Reemplazable por Stripe
// real conservando la firma (success → externalChargeId; fail → failureReason).
// Tests/demos manipulan `mockChargeFailures` para simular fallos.
// ─────────────────────────────────────────────────────────────────────────────

const mockChargeFailures = new Map<string, number>();

export function setMockChargeFailures(paymentMethodId: string, fails: number): void {
  mockChargeFailures.set(paymentMethodId, fails);
}

export function clearMockChargeFailures(): void {
  mockChargeFailures.clear();
}

async function mockCobrar(
  paymentMethodId: string,
): Promise<{ success: boolean; externalChargeId?: string; failureReason?: string }> {
  const pendingFails = mockChargeFailures.get(paymentMethodId) ?? 0;
  if (pendingFails > 0) {
    mockChargeFailures.set(paymentMethodId, pendingFails - 1);
    return { success: false, failureReason: "Tarjeta declinada (mock)" };
  }
  return { success: true, externalChargeId: `ch_mock_${randomUUID().slice(0, 12)}` };
}

// Cobra la suscripción: usa Stripe (off-session) si está configurado y el tenant
// tiene customer + tarjeta real de Stripe; si no, cae al mock. `invoice.total` ya
// está en centavos. Idempotency por invoice para no duplicar el cobro en reintentos.
async function cobrarSuscripcion(
  invoice: {
    id: string;
    total: number;
    currency: string;
    invoiceNumber: string;
    attempts: number;
    stripeIntentId?: string | undefined;
  },
  tenant: { stripeCustomerId: string | null },
  pm: { id: string; externalMethodId: string | null },
): Promise<{ success: boolean; externalChargeId?: string; failureReason?: string }> {
  const stripe = stripeBilling();
  const customerId = tenant.stripeCustomerId;
  const pmId = pm.externalMethodId;
  const esTarjetaStripe = !!pmId && pmId.startsWith("pm_") && !pmId.startsWith("pm_mock_");
  if (stripe && customerId && pmId && esTarjetaStripe) {
    if (!invoice.stripeIntentId)
      return { success: false, failureReason: "No se pudo preparar el intento de pago" };
    let intent = await stripe.obtenerIntent(invoice.stripeIntentId);
    if (
      intent.customer !== customerId ||
      intent.amount !== invoice.total ||
      intent.currency?.toUpperCase() !== invoice.currency.toUpperCase()
    )
      throw new BillingError(409, "El intento de pago no coincide con la factura");
    if (["requires_confirmation", "requires_payment_method"].includes(intent.status)) {
      try {
        intent = await stripe.confirmarIntent(
          intent.id,
          pmId,
          `inv_${invoice.id}_confirm_${invoice.attempts}`,
        );
      } catch {
        return {
          success: false,
          externalChargeId: invoice.stripeIntentId,
          failureReason:
            "El banco no confirmó el pago. Revisa tu tarjeta o completa la autenticación.",
        };
      }
    }
    return {
      success: intent.status === "succeeded",
      externalChargeId: intent.id,
      ...(intent.status !== "succeeded"
        ? {
            failureReason:
              intent.status === "requires_action"
                ? "Completa la autenticación de tu banco en Mi suscripción"
                : "El banco aún no confirmó el pago",
          }
        : {}),
    };
  }
  if (!mockBillingAllowed())
    return {
      success: false,
      failureReason: "Proveedor de cobro o tarjeta no configurados. No se realizó ningún cobro.",
    };
  return mockCobrar(pm.id);
}

// ─────────────────────────────────────────────────────────────────────────────
// Signup público + auth admin tenant
// ─────────────────────────────────────────────────────────────────────────────

export interface SignupInput {
  slug: string;
  name: string;
  legalName?: string | undefined;
  vertical:
    | "retail_mayoreo"
    | "abarrotes"
    | "salud_vet"
    | "salud_humana"
    | "despacho_contable"
    | "otro";
  country?: string | undefined;
  currency?: string | undefined;
  rfc?: string | undefined;
  planCode: string;
  interval?: "monthly" | "yearly" | undefined;
  billingEmail: string;
  adminEmail: string;
  adminPassword: string;
  adminName: string;
  partnerId?: string | undefined;
  couponCode?: string | undefined;
}

export interface SignupResult {
  tenant: Tenant;
  admin: TenantUserAdmin;
  subscription: Subscription;
  ownerEmailVerificationToken?: string;
}

async function resolverCuponSignup(
  master: MasterPrismaClient,
  code: string | undefined,
): Promise<string | undefined> {
  if (!code) return undefined;
  const coupon = await master.coupon.findUnique({ where: { code } });
  return coupon?.isActive ? coupon.id : undefined;
}

function tenantUpdateDataFromSignup(input: SignupInput, currency: string, trialEnd: Date | null) {
  const data: Record<string, unknown> = {
    vertical: input.vertical,
    country: input.country ?? "MX",
    currencyDefault: currency,
    trialEndsAt: trialEnd,
  };
  if (input.legalName !== undefined) data.legalName = input.legalName;
  if (input.rfc !== undefined) data.rfc = input.rfc;
  if (input.partnerId !== undefined) {
    data.partnerId = input.partnerId;
    data.partnerAttributedUntil = null;
  }
  return data;
}

export async function signupPublico(
  master: MasterPrismaClient,
  input: SignupInput,
  options: { requireOwnerEmailVerification?: boolean } = {},
): Promise<SignupResult> {
  if (!/^[a-z0-9-]{3,40}$/.test(input.slug)) {
    throw new BillingError(400, "Slug inválido (3-40 chars, [a-z0-9-])");
  }
  const existing = await master.tenant.findUnique({ where: { slug: input.slug } });
  if (existing) throw new BillingError(409, "Slug ya tomado");

  const plan = await master.plan.findUnique({ where: { code: input.planCode } });
  if (!plan || !plan.active) throw new BillingError(404, "Plan no encontrado o inactivo");

  const currency = input.currency ?? "MXN";
  const interval = input.interval ?? "monthly";
  let price = await master.planPrice.findUnique({
    where: { planId_currency_interval: { planId: plan.id, currency, interval } },
  });
  // Older catalogue plans stored their monthly price directly on Plan.
  if (!price && interval === "monthly" && currency === plan.currency) {
    price = await master.planPrice.upsert({
      where: { planId_currency_interval: { planId: plan.id, currency, interval } },
      create: { planId: plan.id, currency, interval, unitAmount: plan.priceCents },
      update: {},
    });
  }
  if (!price) throw new BillingError(400, `Plan sin precio para ${currency}/${interval}`);

  const requireOwnerEmailVerification = options.requireOwnerEmailVerification === true;
  // For public signup, never give the chosen password to an active account before
  // the inbox is proven. A fresh random secret is replaced after confirmation.
  const initialPassword = requireOwnerEmailVerification
    ? randomBytes(32).toString("base64url")
    : input.adminPassword;
  try {
    await onboardTenant({
      slug: input.slug,
      name: input.name,
      planCode: plan.code,
      vertical: input.vertical,
      failIfExists: true,
      ownerEmail: input.adminEmail,
      ownerPassword: initialPassword,
      ownerNombre: input.adminName,
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message === "TENANT_ALREADY_EXISTS" || ("code" in err && err.code === "P2002"))
    )
      throw new BillingError(409, "Slug ya tomado");
    throw err;
  }

  const now = new Date();
  const trialEnd = requireOwnerEmailVerification ? null : daysFromNow(TRIAL_DAYS);
  const updated = await master.tenant.update({
    where: { slug: input.slug },
    data: tenantUpdateDataFromSignup(input, currency, trialEnd),
  });

  const passwordHash = await argon2Hash(initialPassword);
  const admin = await master.tenantUserAdmin.create({
    data: {
      tenantId: updated.id,
      email: input.adminEmail,
      passwordHash,
      name: input.adminName,
      roleAdmin: "owner",
      isPrimary: true,
    },
  });

  await master.tenantSettingsMaster.create({
    data: { tenantId: updated.id, billingEmail: input.billingEmail },
  });

  const couponId = await resolverCuponSignup(master, input.couponCode);
  const subscription = await master.subscription.create({
    data: {
      tenantId: updated.id,
      planId: plan.id,
      status: "trialing",
      currency,
      interval,
      trialStart: requireOwnerEmailVerification ? null : now,
      trialEnd,
      currentPeriodStart: now,
      currentPeriodEnd: trialEnd ?? now,
      ...(couponId ? { discountCouponId: couponId } : {}),
    },
  });

  if (couponId) {
    await master.couponRedemption.create({
      data: { couponId, tenantId: updated.id, subscriptionId: subscription.id },
    });
    await master.coupon.update({
      where: { id: couponId },
      data: { timesRedeemed: { increment: 1 } },
    });
  }

  await seedTenantDefaults(input.slug).catch(() => undefined);

  let ownerEmailVerificationToken: string | undefined;
  if (requireOwnerEmailVerification) {
    const tenantDb = getTenantClient(input.slug);
    const owner = await tenantDb.usuario.update({
      where: { email: input.adminEmail },
      data: { isActive: false },
      select: { id: true },
    });
    await master.usuarioDirectorio.updateMany({
      where: { tenantId: updated.id, usuarioId: owner.id },
      data: { activo: false },
    });
    ownerEmailVerificationToken = randomBytes(32).toString("base64url");
    await master.tenantOwnerEmailVerification.create({
      data: {
        tenantId: updated.id,
        email: input.adminEmail,
        tokenHash: hashOwnerEmailVerificationToken(ownerEmailVerificationToken),
        ownerPasswordHash: await argon2Hash(input.adminPassword),
        expiresAt: new Date(Date.now() + OWNER_EMAIL_VERIFICATION_TTL_MS),
        resendCount: 0,
      },
    });
  }

  return {
    tenant: updated,
    admin,
    subscription,
    ...(ownerEmailVerificationToken ? { ownerEmailVerificationToken } : {}),
  };
}

function hashOwnerEmailVerificationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function reenviarVerificacionCorreoDueno(
  master: MasterPrismaClient,
  input: { tenantSlug: string; email: string },
): Promise<string | null> {
  const tenant = await master.tenant.findUnique({
    where: { slug: input.tenantSlug },
    select: { id: true, slug: true },
  });
  if (!tenant) return null;
  const pending = await master.tenantOwnerEmailVerification.findUnique({
    where: { tenantId: tenant.id },
  });
  if (!pending || pending.email !== input.email.toLowerCase() || pending.activatedAt) return null;

  // A prior request may have recorded proof but died while activating the
  // tenant schema. Resend is also a safe recovery trigger for that idempotent
  // activation; no new password or session is created.
  if (pending.verifiedAt) {
    await activarDuenoConfirmado(master, {
      id: pending.id,
      tenantId: pending.tenantId,
      tenantSlug: tenant.slug,
      email: pending.email,
      ownerPasswordHash: pending.ownerPasswordHash,
    });
    return null;
  }

  return master.$transaction(async (tx) => {
    // Serialize resend decisions per tenant row so concurrent requests and
    // distributed IPs cannot bypass the durable per-account budget.
    await tx.$queryRaw`SELECT id FROM tenant_owner_email_verifications WHERE id = ${pending.id} FOR UPDATE`;
    const current = await tx.tenantOwnerEmailVerification.findUnique({ where: { id: pending.id } });
    if (
      !current ||
      current.email !== input.email.toLowerCase() ||
      current.activatedAt ||
      current.verifiedAt
    )
      return null;

    const now = new Date();
    if (
      current.resendLastSentAt &&
      current.resendLastSentAt.getTime() > now.getTime() - OWNER_EMAIL_RESEND_COOLDOWN_MS
    )
      return null;

    const windowExpired =
      !current.resendWindowStartedAt ||
      current.resendWindowStartedAt.getTime() <= now.getTime() - OWNER_EMAIL_RESEND_WINDOW_MS;
    const count = windowExpired ? 0 : current.resendCount;
    if (count >= OWNER_EMAIL_RESEND_MAX_PER_WINDOW) return null;

    const token = randomBytes(32).toString("base64url");
    await tx.tenantOwnerEmailVerification.update({
      where: { id: current.id },
      data: {
        tokenHash: hashOwnerEmailVerificationToken(token),
        expiresAt: new Date(now.getTime() + OWNER_EMAIL_VERIFICATION_TTL_MS),
        resendWindowStartedAt: windowExpired ? now : current.resendWindowStartedAt,
        resendLastSentAt: now,
        resendCount: count + 1,
      },
    });
    return token;
  });
}

export async function verificarCorreoDueno(
  master: MasterPrismaClient,
  token: string,
): Promise<boolean> {
  let verification = await master.tenantOwnerEmailVerification.findUnique({
    where: { tokenHash: hashOwnerEmailVerificationToken(token) },
    include: { tenant: { select: { slug: true } } },
  });
  const now = new Date();
  if (
    !verification ||
    verification.activatedAt ||
    (!verification.verifiedAt && verification.expiresAt <= now)
  )
    return false;

  if (!verification.verifiedAt) {
    const claimed = await master.tenantOwnerEmailVerification.updateMany({
      where: { id: verification.id, verifiedAt: null, activatedAt: null, expiresAt: { gt: now } },
      data: { verifiedAt: now },
    });
    if (claimed.count !== 1) {
      // Another request may have claimed the same proof and then been
      // interrupted. Reload and resume only that already-verified activation.
      const current = await master.tenantOwnerEmailVerification.findUnique({
        where: { id: verification.id },
        include: { tenant: { select: { slug: true } } },
      });
      if (!current?.verifiedAt || current.activatedAt) return false;
      verification = current;
    } else {
      verification = { ...verification, verifiedAt: now };
    }
  }

  await activarDuenoConfirmado(master, {
    id: verification.id,
    tenantId: verification.tenantId,
    tenantSlug: verification.tenant.slug,
    email: verification.email,
    ownerPasswordHash: verification.ownerPasswordHash,
  });
  return true;
}

async function activarDuenoConfirmado(
  master: MasterPrismaClient,
  input: {
    id: string;
    tenantId: string;
    tenantSlug: string;
    email: string;
    ownerPasswordHash: string;
  },
): Promise<void> {
  const tenantDb = getTenantClient(input.tenantSlug);
  const owner = await tenantDb.usuario.update({
    where: { email: input.email },
    data: { passwordHash: input.ownerPasswordHash, isActive: true },
    select: { id: true },
  });
  await master.$transaction(async (tx) => {
    const now = new Date();
    const trialEnd = daysFromNow(TRIAL_DAYS);
    await tx.usuarioDirectorio.updateMany({
      where: { tenantId: input.tenantId, usuarioId: owner.id },
      data: { activo: true },
    });
    await tx.tenantUserAdmin.update({
      where: { tenantId_email: { tenantId: input.tenantId, email: input.email } },
      data: { passwordHash: input.ownerPasswordHash },
    });
    await tx.tenant.updateMany({
      where: { id: input.tenantId, trialEndsAt: null },
      data: { trialEndsAt: trialEnd },
    });
    await tx.subscription.updateMany({
      where: { tenantId: input.tenantId, status: "trialing", trialStart: null, trialEnd: null },
      data: {
        trialStart: now,
        trialEnd,
        currentPeriodStart: now,
        currentPeriodEnd: trialEnd,
      },
    });
    await tx.tenantOwnerEmailVerification.updateMany({
      where: { id: input.id, verifiedAt: { not: null }, activatedAt: null },
      data: { activatedAt: now },
    });
  });
}

export interface AdminTenantPrincipal {
  id: string;
  email: string;
  name: string;
  tenantId: string;
  tenantSlug: string;
  roleAdmin: "owner" | "billing_only" | "viewer";
}

export async function loginAdminTenant(
  master: MasterPrismaClient,
  input: { tenantSlug: string; email: string; password: string },
): Promise<AdminTenantPrincipal> {
  const tenant = await master.tenant.findUnique({ where: { slug: input.tenantSlug } });
  if (!tenant) {
    await burnPasswordTiming(input.password);
    throw new BillingError(401, "Credenciales inválidas");
  }
  const admin = await master.tenantUserAdmin.findUnique({
    where: { tenantId_email: { tenantId: tenant.id, email: input.email } },
  });
  if (!admin || admin.archivedAt) {
    await burnPasswordTiming(input.password);
    throw new BillingError(401, "Credenciales inválidas");
  }
  const ok = await argon2Verify(admin.passwordHash, input.password);
  if (!ok) throw new BillingError(401, "Credenciales inválidas");
  const pendingEmailVerification = await master.tenantOwnerEmailVerification.findUnique({
    where: { tenantId: tenant.id },
    select: { email: true, activatedAt: true },
  });
  if (pendingEmailVerification?.email === admin.email && !pendingEmailVerification.activatedAt) {
    throw new BillingError(401, "Confirma tu correo antes de iniciar sesión");
  }
  await master.tenantUserAdmin.update({
    where: { id: admin.id },
    data: { lastLoginAt: new Date() },
  });
  return {
    id: admin.id,
    email: admin.email,
    name: admin.name,
    tenantId: tenant.id,
    tenantSlug: tenant.slug,
    roleAdmin: admin.roleAdmin,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Contexto del admin tenant (mi suscripción, features, plan)
// ─────────────────────────────────────────────────────────────────────────────

export async function getBillingContext(
  master: MasterPrismaClient,
  tenantId: string,
): Promise<unknown> {
  const tenant = await master.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    include: { plan: { include: { features: true, prices: { where: { isActive: true } } } } },
  });
  const subscription = await master.subscription.findFirst({
    where: { tenantId, status: { not: "canceled" } },
    orderBy: { createdAt: "desc" },
    include: { discountCoupon: true, plan: { include: { prices: { where: { isActive: true } } } } },
  });
  const paymentMethods = await master.paymentMethod.findMany({
    where: { tenantId },
    orderBy: { isDefault: "desc" },
  });
  return { tenant, subscription, paymentMethods };
}

export async function listInvoices(
  master: MasterPrismaClient,
  tenantId: string,
): Promise<unknown[]> {
  return master.invoice.findMany({
    where: { tenantId },
    orderBy: { createdAt: "desc" },
    include: { items: true, payments: true },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Payment methods (mock)
// ─────────────────────────────────────────────────────────────────────────────

export interface AddPaymentMethodInput {
  type: "card" | "oxxo" | "spei" | "manual";
  setDefault?: boolean | undefined;
  /** payment_method de Stripe confirmado en el frontend (SetupIntent). */
  paymentMethodId?: string | undefined;
  last4?: string | undefined;
  brand?: string | undefined;
  expMonth?: number | undefined;
  expYear?: number | undefined;
}

interface DatosTarjeta {
  last4?: string;
  brand?: string;
  expMonth?: number;
  expYear?: number;
}

export async function agregarPaymentMethod(
  master: MasterPrismaClient,
  tenantId: string,
  input: AddPaymentMethodInput,
) {
  const stripe = stripeBilling();
  if ((!stripe || !input.paymentMethodId) && !mockBillingAllowed()) {
    throw new BillingError(
      503,
      "Configura el proveedor de cobro y registra una tarjeta válida antes de continuar",
    );
  }
  let externalMethodId = `pm_mock_${randomUUID().slice(0, 12)}`;
  let tarjeta: DatosTarjeta = {
    ...(input.last4 !== undefined ? { last4: input.last4 } : {}),
    ...(input.brand !== undefined ? { brand: input.brand } : {}),
    ...(input.expMonth !== undefined ? { expMonth: input.expMonth } : {}),
    ...(input.expYear !== undefined ? { expYear: input.expYear } : {}),
  };

  // Tarjeta real de Stripe: el pm ya quedó ligado al customer vía el SetupIntent;
  // leemos sus datos de Stripe (no confiamos en los que mande el cliente).
  if (input.paymentMethodId && stripe) {
    externalMethodId = input.paymentMethodId;
    const t = await stripe.getTarjeta(input.paymentMethodId);
    const tenant = await master.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { stripeCustomerId: true },
    });
    if (!tenant.stripeCustomerId || t.customerId !== tenant.stripeCustomerId)
      throw new BillingError(403, "La tarjeta no pertenece a esta cuenta de facturación");
    tarjeta = {
      ...(t.last4 ? { last4: t.last4 } : {}),
      ...(t.brand ? { brand: t.brand } : {}),
      ...(t.expMonth ? { expMonth: t.expMonth } : {}),
      ...(t.expYear ? { expYear: t.expYear } : {}),
    };
  }

  if (input.setDefault) {
    await master.paymentMethod.updateMany({ where: { tenantId }, data: { isDefault: false } });
  }
  const has = await master.paymentMethod.count({ where: { tenantId } });
  return master.paymentMethod.create({
    data: {
      tenantId,
      type: input.type,
      isDefault: input.setDefault ?? has === 0,
      externalMethodId,
      ...tarjeta,
    },
  });
}

// Asegura (y persiste) el customer de Stripe del tenant. Lo crea con el email del
// admin la primera vez. Necesario para guardar tarjetas y cobrar off-session.
async function asegurarStripeCustomer(
  master: MasterPrismaClient,
  tenantId: string,
  stripe: NonNullable<ReturnType<typeof stripeBilling>>,
): Promise<string> {
  const tenant = await master.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { stripeCustomerId: true, commercialName: true, legalName: true },
  });
  if (tenant.stripeCustomerId) return tenant.stripeCustomerId;

  const admin = await master.tenantUserAdmin.findFirst({
    where: { tenantId },
    select: { email: true },
    orderBy: { createdAt: "asc" },
  });
  const name = tenant.commercialName ?? tenant.legalName ?? null;
  const { customerId } = await stripe.crearCustomer({
    email: admin?.email ?? `tenant+${tenantId}@gaessoft.mx`,
    metadata: { tenantId },
    ...(name ? { name } : {}),
  });
  await master.tenant.update({ where: { id: tenantId }, data: { stripeCustomerId: customerId } });
  return customerId;
}

/** SetupIntent para que el dueño guarde su tarjeta desde "Mi suscripción". */
export async function crearSetupIntentTenant(
  master: MasterPrismaClient,
  tenantId: string,
): Promise<{ clientSecret: string }> {
  const stripe = stripeBilling();
  if (!stripe) throw new BillingError(503, "Stripe no está configurado");
  const customerId = await asegurarStripeCustomer(master, tenantId, stripe);
  const si = await stripe.crearSetupIntent(customerId);
  return { clientSecret: si.clientSecret };
}

// ─────────────────────────────────────────────────────────────────────────────
// Cupones
// ─────────────────────────────────────────────────────────────────────────────

export async function aplicarCuponASubscripcion(
  master: MasterPrismaClient,
  tenantId: string,
  code: string,
) {
  const coupon = await master.coupon.findUnique({ where: { code } });
  if (!coupon || !coupon.isActive) throw new BillingError(404, "Cupón no encontrado o inactivo");
  if (coupon.validUntil && coupon.validUntil < new Date()) {
    throw new BillingError(409, "Cupón vencido");
  }
  if (coupon.maxRedemptions && coupon.timesRedeemed >= coupon.maxRedemptions) {
    throw new BillingError(409, "Cupón agotado");
  }
  const yaRedimido = await master.couponRedemption.findUnique({
    where: { couponId_tenantId: { couponId: coupon.id, tenantId } },
  });
  if (yaRedimido) throw new BillingError(409, "Ya usaste este cupón");

  const sub = await master.subscription.findFirst({
    where: { tenantId },
    orderBy: { createdAt: "desc" },
  });
  if (!sub) throw new BillingError(404, "Sin suscripción");

  await master.subscription.update({
    where: { id: sub.id },
    data: { discountCouponId: coupon.id },
  });
  await master.couponRedemption.create({
    data: { couponId: coupon.id, tenantId, subscriptionId: sub.id },
  });
  await master.coupon.update({
    where: { id: coupon.id },
    data: { timesRedeemed: { increment: 1 } },
  });
  return {
    applied: true,
    couponCode: coupon.code,
    discount: coupon.discountValue,
    type: coupon.discountType,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Cambio de plan (upgrade con prorrateo; downgrade no soportado V1)
// ─────────────────────────────────────────────────────────────────────────────

export async function cambiarPlan(
  master: MasterPrismaClient,
  tenantId: string,
  newPlanCode: string,
) {
  const sub = await master.subscription.findFirst({
    where: { tenantId, status: { not: "canceled" } },
    orderBy: { createdAt: "desc" },
    include: { plan: true },
  });
  if (!sub) throw new BillingError(404, "Sin suscripción");
  if (sub.status !== "active" && sub.status !== "trialing") {
    throw new BillingError(409, `No se puede cambiar plan en estado ${sub.status}`);
  }
  const newPlan = await master.plan.findUnique({ where: { code: newPlanCode } });
  if (!newPlan || !newPlan.active) throw new BillingError(404, "Plan destino no encontrado");
  if (newPlan.id === sub.planId) {
    throw new BillingError(409, "Ya estás en ese plan");
  }
  if (newPlan.tierOrder < sub.plan.tierOrder) {
    throw new BillingError(
      400,
      "Downgrade no soportado V1 — toma efecto al final del período (próximamente)",
    );
  }

  const oldPrice = await master.planPrice.findUnique({
    where: {
      planId_currency_interval: {
        planId: sub.planId,
        currency: sub.currency,
        interval: sub.interval,
      },
    },
  });
  const newPrice = await master.planPrice.findUnique({
    where: {
      planId_currency_interval: {
        planId: newPlan.id,
        currency: sub.currency,
        interval: sub.interval,
      },
    },
  });
  if (!oldPrice || !newPrice) throw new BillingError(400, "Falta precio para esa moneda/intervalo");

  const now = new Date();
  const prorrateo = calcularProrrateo({
    oldUnitAmount: oldPrice.unitAmount,
    newUnitAmount: newPrice.unitAmount,
    periodStart: sub.currentPeriodStart,
    periodEnd: sub.currentPeriodEnd,
    changeAt: now,
  });

  const invoice = await generarInvoiceProrrateo(master, sub.tenantId, sub.id, {
    description: `Prorrateo upgrade ${sub.plan.code} → ${newPlan.code}`,
    amount: prorrateo.amount,
    currency: sub.currency,
  });

  await master.subscription.update({
    where: { id: sub.id },
    data: { planId: newPlan.id },
  });

  return {
    invoiceId: invoice.id,
    amount: prorrateo.amount,
    daysRemaining: prorrateo.daysRemaining,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Generación / cobro de invoices
// ─────────────────────────────────────────────────────────────────────────────

type BillingDb = Pick<
  MasterPrismaClient,
  "invoice" | "planPrice" | "coupon" | "couponRedemption" | "$queryRaw"
>;

async function siguienteFolioInvoice(master: BillingDb): Promise<string> {
  const year = new Date().getUTCFullYear();
  const [counter] = await master.$queryRaw<Array<{ value: number }>>`
    INSERT INTO invoice_folio_counters (year, value) VALUES (${year}, 1)
    ON CONFLICT (year) DO UPDATE SET value = invoice_folio_counters.value + 1
    RETURNING value
  `;
  if (!counter) throw new Error("No se pudo reservar el folio de factura");
  return formatInvoiceNumber(year, counter.value);
}

async function generarInvoiceProrrateo(
  master: MasterPrismaClient,
  tenantId: string,
  subscriptionId: string,
  input: { description: string; amount: number; currency: string },
): Promise<Invoice> {
  const invoiceNumber = await siguienteFolioInvoice(master);
  return master.invoice.create({
    data: {
      tenantId,
      subscriptionId,
      invoiceNumber,
      status: "open",
      subtotal: input.amount,
      total: input.amount,
      currency: input.currency,
      dueDate: new Date(),
      items: {
        create: {
          description: input.description,
          quantity: 1,
          unitAmount: input.amount,
          amount: input.amount,
        },
      },
    },
  });
}

async function generarInvoiceCiclo(
  master: BillingDb,
  sub: {
    id: string;
    tenantId: string;
    planId: string;
    currency: string;
    interval: "monthly" | "yearly";
    discountCouponId: string | null;
    currentPeriodStart: Date;
    currentPeriodEnd: Date;
  },
  plan: { code: string; name: string },
): Promise<Invoice> {
  const price = await master.planPrice.findUnique({
    where: {
      planId_currency_interval: {
        planId: sub.planId,
        currency: sub.currency,
        interval: sub.interval,
      },
    },
  });
  if (!price) throw new BillingError(400, "Plan sin precio para esa moneda/intervalo");

  let total = price.unitAmount;
  let discount = 0;
  if (sub.discountCouponId) {
    const coupon = await master.coupon.findUnique({ where: { id: sub.discountCouponId } });
    const redemption = await master.couponRedemption.findUnique({
      where: { couponId_tenantId: { couponId: sub.discountCouponId, tenantId: sub.tenantId } },
    });
    let withinDuration = true;
    if (coupon?.duration === "once") withinDuration = (redemption?.discountAmountTotal ?? 0) === 0;
    if (coupon?.duration === "repeating") {
      if (!redemption || !coupon.durationInMonths) withinDuration = false;
      else {
        const expires = new Date(redemption.redeemedAt);
        expires.setUTCMonth(expires.getUTCMonth() + coupon.durationInMonths);
        withinDuration = sub.currentPeriodStart < expires;
      }
    }
    if (
      coupon &&
      withinDuration &&
      (coupon.discountType !== "fixed" || !coupon.currency || coupon.currency === sub.currency)
    ) {
      const r = aplicarCupon(total, {
        discountType: coupon.discountType,
        discountValue: coupon.discountValue,
      });
      total = r.amountAfter;
      discount = r.discountApplied;
    }
  }

  const invoiceNumber = await siguienteFolioInvoice(master);
  const items: Array<{
    description: string;
    quantity: number;
    unitAmount: number;
    amount: number;
  }> = [
    {
      description: `Suscripción ${plan.name} (${sub.currency} ${sub.interval})`,
      quantity: 1,
      unitAmount: price.unitAmount,
      amount: price.unitAmount,
    },
  ];
  if (discount > 0) {
    items.push({
      description: "Descuento cupón",
      quantity: 1,
      unitAmount: -discount,
      amount: -discount,
    });
  }

  const invoice = await master.invoice.create({
    data: {
      tenantId: sub.tenantId,
      subscriptionId: sub.id,
      billingCycleKey: `${sub.id}:${sub.currentPeriodStart.toISOString()}`,
      invoiceNumber,
      status: "open",
      periodStart: sub.currentPeriodStart,
      periodEnd: sub.currentPeriodEnd,
      subtotal: price.unitAmount,
      tax: 0,
      total,
      currency: sub.currency,
      dueDate: new Date(),
      items: { create: items },
    },
  });
  if (discount > 0 && sub.discountCouponId) {
    await master.couponRedemption.updateMany({
      where: { couponId: sub.discountCouponId, tenantId: sub.tenantId },
      data: { discountAmountTotal: { increment: discount } },
    });
  }
  return invoice;
}

async function generarCfdiMock(): Promise<string> {
  return `cfdi-mock-${randomUUID()}`;
}

/** Persist an unconfirmed intent before any charge. A crash can leave an unused intent, never a lost charge ID. */
async function prepararIntentDurable(master: MasterPrismaClient, invoiceId: string): Promise<void> {
  const stripe = stripeBilling();
  if (!stripe) return;
  await master.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${invoiceId}, 7710040))`;
      const invoice = await tx.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
        include: {
          tenant: { include: { paymentMethods: { where: { isDefault: true }, take: 1 } } },
        },
      });
      const pm = invoice.tenant.paymentMethods[0];
      if (
        invoice.status !== "open" ||
        invoice.total === 0 ||
        !invoice.tenant.stripeCustomerId ||
        !pm?.externalMethodId?.startsWith("pm_") ||
        pm.externalMethodId.startsWith("pm_mock_") ||
        ["cancelled", "archived"].includes(invoice.tenant.status)
      )
        return;
      if (
        await tx.invoicePayment.findFirst({
          where: { invoiceId, externalChargeId: { startsWith: "pi_" } },
        })
      )
        return;
      const intent = await stripe.prepararCobro({
        customerId: invoice.tenant.stripeCustomerId,
        paymentMethodId: pm.externalMethodId,
        montoCentavos: invoice.total,
        moneda: invoice.currency,
        descripcion: `Suscripción ${invoice.invoiceNumber}`,
        idempotencyKey: `inv_${invoice.id}`,
        metadata: { invoiceId },
      });
      if (!/^pi_[a-zA-Z0-9_]+$/.test(intent.id) || intent.status === "succeeded")
        throw new BillingError(409, "Respuesta inesperada al preparar el pago");
      await tx.invoicePayment.create({
        data: {
          invoiceId,
          paymentMethodId: pm.id,
          amount: invoice.total,
          currency: invoice.currency,
          status: "pending",
          externalChargeId: intent.id,
        },
      });
    },
    { maxWait: 30000, timeout: 30000 },
  );
}

async function intentarPagoInvoice(
  master: MasterPrismaClient,
  invoiceId: string,
): Promise<{ success: boolean; failureReason?: string }> {
  await prepararIntentDurable(master, invoiceId);
  return master.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${invoiceId}, 7710040))`;
      const invoice = await tx.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
        include: {
          tenant: { include: { paymentMethods: { where: { isDefault: true }, take: 1 } } },
        },
      });
      if (invoice.status === "paid") return { success: true };
      if (invoice.status !== "open")
        return { success: false, failureReason: "La factura ya no está abierta" };

      if (invoice.total === 0) {
        await tx.invoice.update({
          where: { id: invoiceId },
          data: { status: "paid", paidAt: new Date(), nextRetryAt: null },
        });
        await reactivarTrasPago(tx, invoice);
        return { success: true };
      }
      if (invoice.tenant.status === "cancelled" || invoice.tenant.status === "archived")
        return { success: false, failureReason: "Negocio inactivo" };
      const pm = invoice.tenant.paymentMethods[0];
      if (!pm) {
        await tx.invoicePayment.create({
          data: {
            invoiceId,
            amount: invoice.total,
            currency: invoice.currency,
            status: "failed",
            failureReason: "Sin método de pago default",
          },
        });
        return { success: false, failureReason: "Sin método de pago default" };
      }

      const prior = await tx.invoicePayment.findFirst({
        where: { invoiceId, externalChargeId: { startsWith: "pi_" } },
        orderBy: { createdAt: "desc" },
      });
      const charge = await cobrarSuscripcion(
        { ...invoice, stripeIntentId: prior?.externalChargeId ?? undefined },
        invoice.tenant,
        pm,
      );
      const paymentData = {
        invoiceId,
        amount: invoice.total,
        currency: invoice.currency,
        paymentMethodId: pm.id,
        status: charge.success ? ("succeeded" as const) : ("failed" as const),
        ...(charge.externalChargeId ? { externalChargeId: charge.externalChargeId } : {}),
        ...(charge.failureReason ? { failureReason: charge.failureReason } : {}),
        ...(charge.success ? { paidAt: new Date() } : {}),
      };
      if (prior?.status === "pending")
        await tx.invoicePayment.update({ where: { id: prior.id }, data: paymentData });
      else await tx.invoicePayment.create({ data: paymentData });

      if (charge.success) {
        const cfdiUuid = mockBillingAllowed() ? await generarCfdiMock() : null;
        await tx.invoice.update({
          where: { id: invoiceId },
          data: {
            status: "paid",
            paidAt: new Date(),
            ...(cfdiUuid ? { cfdiUuid, cfdiPdfUrl: `https://mock.cfdi/${cfdiUuid}.pdf` } : {}),
            nextRetryAt: null,
            attempts: { increment: 1 },
          },
        });
        await reactivarTrasPago(tx, invoice);
        return { success: true };
      }
      return {
        success: false,
        ...(charge.failureReason ? { failureReason: charge.failureReason } : {}),
      };
    },
    { maxWait: 30_000, timeout: 30_000 },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Webhook mock (confirmación de pago externa)
// ─────────────────────────────────────────────────────────────────────────────

export async function procesarWebhookPagoMock(
  master: MasterPrismaClient,
  invoiceId: string,
): Promise<{ paid: boolean; cfdiUuid?: string }> {
  return master.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${invoiceId}, 7710040))`;
    const invoice = await tx.invoice.findUnique({ where: { id: invoiceId } });
    if (!invoice) throw new BillingError(404, "Invoice no encontrada");
    if (invoice.status === "paid") {
      return { paid: true, ...(invoice.cfdiUuid ? { cfdiUuid: invoice.cfdiUuid } : {}) };
    }
    if (invoice.status !== "open")
      throw new BillingError(409, "Solo una factura abierta puede recibir la confirmación de pago");
    const cfdiUuid = await generarCfdiMock();
    const updated = await tx.invoice.update({
      where: { id: invoiceId },
      data: {
        status: "paid",
        paidAt: new Date(),
        cfdiUuid,
        cfdiPdfUrl: `https://mock.cfdi/${cfdiUuid}.pdf`,
      },
    });
    await tx.invoicePayment.create({
      data: {
        invoiceId,
        amount: updated.total,
        currency: updated.currency,
        status: "succeeded",
        externalChargeId: `ch_webhook_${randomUUID().slice(0, 12)}`,
        paidAt: new Date(),
      },
    });
    if (updated.subscriptionId) {
      await tx.subscription.update({
        where: { id: updated.subscriptionId },
        data: { status: "active" },
      });
    }
    return { paid: true, cfdiUuid };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Worker: conversión de trial → cobro al vencer
// ─────────────────────────────────────────────────────────────────────────────

/** Prepare a cycle atomically. If the worker dies after commit, dunning resumes the open invoice. */
async function correrCiclosVencidos(
  master: MasterPrismaClient,
  status: "trialing" | "active",
): Promise<{ procesados: number; cobrados: number; fallidos: number; errores: string[] }> {
  const now = new Date();
  const due = await master.subscription.findMany({
    where: {
      status,
      ...(status === "trialing" ? { trialEnd: { lte: now } } : { currentPeriodEnd: { lte: now } }),
      externalSubscriptionId: null,
      tenant: { deletedAt: null, status: { in: ["trial", "active", "past_due"] } },
    },
    select: { id: true },
    orderBy: { currentPeriodEnd: "asc" },
    take: 100,
  });
  let procesados = 0;
  let cobrados = 0;
  let fallidos = 0;
  const errores: string[] = [];
  for (const candidate of due) {
    try {
      const invoice = await master.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${candidate.id}, 7710045))`;
        const sub = await tx.subscription.findUniqueOrThrow({
          where: { id: candidate.id },
          include: { plan: true, tenant: { include: { settingsMaster: true } } },
        });
        const end = status === "trialing" ? sub.trialEnd : sub.currentPeriodEnd;
        if (
          sub.status !== status ||
          !end ||
          end > now ||
          sub.externalSubscriptionId ||
          sub.tenant.deletedAt ||
          !["trial", "active", "past_due"].includes(sub.tenant.status)
        )
          return null;
        if (sub.cancelAtPeriodEnd) {
          await tx.subscription.update({
            where: { id: sub.id },
            data: { status: "canceled", canceledAt: now },
          });
          const other = await tx.subscription.count({
            where: {
              tenantId: sub.tenantId,
              id: { not: sub.id },
              status: { in: ["trialing", "active", "past_due", "paused"] },
            },
          });
          if (!other)
            await tx.tenant.update({ where: { id: sub.tenantId }, data: { status: "cancelled" } });
          return null;
        }
        if (sub.pauseCollectionUntil && sub.pauseCollectionUntil > now) return null;
        if (
          await tx.invoice.count({
            where: { subscriptionId: sub.id, status: "open", periodStart: { not: null } },
          })
        )
          return null;
        const period = siguientePeriodo(end, sub.interval);
        const created = await generarInvoiceCiclo(
          tx,
          {
            ...sub,
            currentPeriodStart: period.start,
            currentPeriodEnd: period.end,
          },
          sub.plan,
        );
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            currentPeriodStart: period.start,
            currentPeriodEnd: period.end,
            status: "past_due",
          },
        });
        await tx.tenant.update({ where: { id: sub.tenantId }, data: { status: "past_due" } });
        return {
          id: created.id,
          autoCharge: sub.tenant.settingsMaster?.autoChargeEnabled !== false,
          total: created.total,
        };
      });
      if (!invoice) continue;
      procesados++;
      if (!invoice.autoCharge && invoice.total > 0) continue;
      const result = await intentarPagoInvoice(master, invoice.id);
      const current = await master.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
      if (result.success) {
        cobrados++;
      } else {
        fallidos++;
        const retry = siguienteDunning({ attemptsSoFar: 0, dueDate: current.dueDate });
        if (retry.action === "retry")
          await master.invoice.updateMany({
            where: { id: current.id, status: "open", attempts: 0 },
            data: { attempts: 1, nextRetryAt: retry.nextRetryAt },
          });
      }
    } catch {
      // Do not block other businesses or expose provider errors/secrets in logs.
      errores.push(candidate.id);
    }
  }
  return { procesados, cobrados, fallidos, errores };
}

export function correrTrialConversions(master: MasterPrismaClient) {
  return correrCiclosVencidos(master, "trialing");
}

export function correrRenovaciones(master: MasterPrismaClient) {
  return correrCiclosVencidos(master, "active");
}

// ─────────────────────────────────────────────────────────────────────────────
// Worker: dunning de invoices vencidas
// ─────────────────────────────────────────────────────────────────────────────

async function suspenderPorMora(
  master: MasterPrismaClient,
  invoice: { id: string; tenantId: string; subscriptionId: string | null },
  updateInvoiceData: Record<string, unknown> = { status: "uncollectible" },
): Promise<void> {
  await master.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${invoice.id}, 7710040))`;
    const changed = await tx.invoice.updateMany({
      where: { id: invoice.id, status: "open" },
      data: updateInvoiceData,
    });
    if (changed.count !== 1) return;
    if (invoice.subscriptionId)
      await tx.subscription.updateMany({
        where: { id: invoice.subscriptionId, status: { not: "canceled" } },
        data: { status: "unpaid" },
      });
    await tx.tenant.updateMany({
      where: { id: invoice.tenantId, status: { notIn: ["cancelled", "archived"] } },
      data: { status: "suspended" },
    });
  });
}

async function reactivarTrasPago(
  master: Pick<MasterPrismaClient, "subscription" | "tenant">,
  invoice: { tenantId: string; subscriptionId: string | null },
): Promise<void> {
  if (invoice.subscriptionId) {
    await master.subscription.updateMany({
      where: { id: invoice.subscriptionId, status: { not: "canceled" } },
      data: { status: "active" },
    });
  }
  await master.tenant.updateMany({
    where: { id: invoice.tenantId, status: { notIn: ["cancelled", "archived"] } },
    data: { status: "active" },
  });
}

async function procesarFalloDunning(
  master: MasterPrismaClient,
  invoice: {
    id: string;
    tenantId: string;
    subscriptionId: string | null;
    attempts: number;
    dueDate: Date;
  },
): Promise<{ suspendido: boolean }> {
  const next = siguienteDunning({ attemptsSoFar: invoice.attempts + 1, dueDate: invoice.dueDate });
  const updateData =
    next.action === "retry"
      ? { attempts: invoice.attempts + 1, nextRetryAt: next.nextRetryAt }
      : { attempts: invoice.attempts + 1, status: "uncollectible" as const };
  if (next.action === "suspend") {
    await suspenderPorMora(master, invoice, updateData);
    return { suspendido: true };
  }
  await master.invoice.updateMany({ where: { id: invoice.id, status: "open" }, data: updateData });
  return { suspendido: false };
}

export async function correrDunningCiclo(master: MasterPrismaClient): Promise<{
  procesados: number;
  cobrados: number;
  suspendidos: number;
}> {
  const now = new Date();
  const pendientes = await master.invoice.findMany({
    where: {
      status: "open",
      tenant: {
        deletedAt: null,
        status: { notIn: ["cancelled", "archived"] },
        OR: [{ settingsMaster: { is: null } }, { settingsMaster: { autoChargeEnabled: true } }],
      },
      AND: [
        {
          OR: [
            { subscriptionId: null },
            {
              subscription: {
                externalSubscriptionId: null,
                status: { notIn: ["canceled", "paused"] },
                OR: [{ pauseCollectionUntil: null }, { pauseCollectionUntil: { lte: now } }],
              },
            },
          ],
        },
      ],
      OR: [{ nextRetryAt: { lte: now } }, { nextRetryAt: null, dueDate: { lte: now } }],
    },
  });

  let cobrados = 0;
  let suspendidos = 0;

  for (const invoice of pendientes) {
    const decisionPrev = siguienteDunning({
      attemptsSoFar: invoice.attempts,
      dueDate: invoice.dueDate,
    });

    if (decisionPrev.action === "suspend") {
      await suspenderPorMora(master, invoice);
      suspendidos += 1;
      continue;
    }

    const res = await intentarPagoInvoice(master, invoice.id);
    if (res.success) {
      cobrados += 1;
      continue;
    }
    const current = await master.invoice.findUnique({
      where: { id: invoice.id },
      select: { status: true },
    });
    if (current?.status !== "open") continue;
    const fallo = await procesarFalloDunning(master, invoice);
    if (fallo.suspendido) suspendidos += 1;
  }

  return { procesados: pendientes.length, cobrados, suspendidos };
}

/** Owner-initiated recovery of an existing Stripe intent; never trusts client payment success. */
export async function recuperarPagoInvoice(
  master: MasterPrismaClient,
  tenantId: string,
  invoiceId: string,
) {
  const invoice = await master.invoice.findFirst({
    where: { id: invoiceId, tenantId },
    include: {
      tenant: true,
      payments: {
        where: { externalChargeId: { startsWith: "pi_" } },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  });
  if (!invoice) throw new BillingError(404, "Factura no encontrada");
  if (invoice.status === "paid") return { status: "succeeded" as const };
  if (invoice.status !== "open") throw new BillingError(409, "Esta factura ya no admite pagos");
  const stripe = stripeBilling();
  if (!stripe) throw new BillingError(503, "Stripe no está configurado");
  const intentId = invoice.payments[0]?.externalChargeId;
  if (!intentId)
    throw new BillingError(409, "Esta factura aún no tiene un intento de pago de Stripe");
  const intent = await stripe.obtenerIntent(intentId);
  if (
    !invoice.tenant.stripeCustomerId ||
    intent.customer !== invoice.tenant.stripeCustomerId ||
    intent.amount !== invoice.total ||
    intent.currency?.toUpperCase() !== invoice.currency.toUpperCase()
  )
    throw new BillingError(409, "No se pudo validar el intento de pago de esta factura");
  if (intent.status === "succeeded") {
    await confirmarPagoStripe(master, {
      tipo: "pago_exitoso",
      chargeId: intent.id,
      montoCentavos: intent.amount_received ?? 0,
      raw: { ...intent },
    });
    const current = await master.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    if (current.status !== "paid")
      throw new BillingError(409, "El pago está pendiente de conciliación");
    return { status: "succeeded" as const };
  }
  if (intent.status === "processing") return { status: "processing" as const };
  if (
    !["requires_action", "requires_confirmation", "requires_payment_method"].includes(
      intent.status,
    ) ||
    !intent.client_secret
  )
    throw new BillingError(409, "El banco no permite completar este intento de pago");
  const pm = await master.paymentMethod.findFirst({ where: { tenantId, isDefault: true } });
  const paymentMethodId = pm?.externalMethodId ?? intent.payment_method;
  if (!paymentMethodId?.startsWith("pm_"))
    throw new BillingError(409, "Agrega una tarjeta para completar el pago");
  const card = await stripe.getTarjeta(paymentMethodId);
  if (card.customerId !== invoice.tenant.stripeCustomerId)
    throw new BillingError(403, "La tarjeta no pertenece a esta cuenta");
  return { status: intent.status, clientSecret: intent.client_secret, paymentMethodId };
}
