import { getTenantClient } from "@gaespos/db";
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { buildTenantPrincipal, loadTenantUserById } from "../auth-tenant/service.js";
import { estadoConnect, iniciarOnboardingConnect } from "./connect-service.js";
import {
  changePlanSchema,
  couponApplySchema,
  loginAdminTenantSchema,
  ownerEmailVerificationSchema,
  paymentMethodSchema,
  resendOwnerEmailVerificationSchema,
  signupSchema,
  webhookSchema,
} from "./schemas.js";
import {
  BillingError,
  agregarPaymentMethod,
  aplicarCuponASubscripcion,
  cambiarPlan,
  correrDunningCiclo,
  correrTrialConversions,
  crearSetupIntentTenant,
  getBillingContext,
  listInvoices,
  loginAdminTenant,
  procesarWebhookPagoMock,
  recuperarPagoInvoice,
  reenviarVerificacionCorreoDueno,
  setMockChargeFailures,
  signupPublico,
  verificarCorreoDueno,
} from "./service.js";
import { stripePublishableKey } from "./stripe.js";

function errLabel(s: number): string {
  if (s === 503) return "Service Unavailable";
  if (s >= 500) return "Internal";
  if (s === 404) return "Not Found";
  if (s === 409) return "Conflict";
  if (s === 403) return "Forbidden";
  if (s === 401) return "Unauthorized";
  return "Bad Request";
}

function handleErr(reply: FastifyReply, err: unknown): boolean {
  if (err instanceof BillingError) {
    reply.code(err.statusCode).send({
      statusCode: err.statusCode,
      error: errLabel(err.statusCode),
      message: err.message,
      ...(err.extra ?? {}),
    });
    return true;
  }
  return false;
}

declare module "fastify" {
  interface FastifyRequest {
    billingTenantId?: string;
  }
}

function tenantIdFrom(req: FastifyRequest): string {
  if (!req.billingTenantId) {
    throw new BillingError(401, "Sesión de admin del tenant requerida");
  }
  return req.billingTenantId;
}

async function enviarCorreoVerificacionDueno(
  app: FastifyInstance,
  email: string,
  token: string,
): Promise<boolean> {
  try {
    const webAdminLink = new URL(app.webAdminUrl);
    webAdminLink.hash = new URLSearchParams({ verificarCorreo: token }).toString();
    const link = webAdminLink.toString();
    const result = await app.emailProviderFactory().enviar({
      para: email,
      asunto: "Confirma el correo de tu negocio",
      html: `<p>Confirma que controlas este correo para activar la cuenta del dueño.</p><p><a href="${link}">Confirmar correo</a></p><p>Si no solicitaste esta cuenta, ignora este mensaje.</p>`,
      texto: `Confirma el correo de tu negocio abriendo este enlace: ${link}\n\nSi no solicitaste esta cuenta, ignora este mensaje.`,
    });
    return result.aceptado;
  } catch {
    // Keep pending signups recoverable through the resend endpoint. Never log
    // addresses or verification tokens from this security-sensitive flow.
    return false;
  }
}

/**
 * Rutas públicas: signup self-serve + login admin tenant.
 */
export const billingPublicRoutes: FastifyPluginAsync = async (app) => {
  app.get("/auth/plans", async () => {
    const plans = await app.masterPrisma.plan.findMany({
      where: { isPublic: true, active: true },
      orderBy: { tierOrder: "asc" },
      select: {
        id: true,
        code: true,
        name: true,
        priceCents: true,
        currency: true,
        tierOrder: true,
        prices: { where: { isActive: true } },
      },
    });
    return plans;
  });

  app.post(
    "/auth/signup",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = signupSchema.parse(req.body);
      if (!app.verticalesActivas.has(body.vertical)) {
        return reply.code(422).send({
          statusCode: 422,
          error: "Unprocessable Entity",
          message: "Por ahora no se pueden registrar negocios de ese giro",
        });
      }
      try {
        const result = await signupPublico(app.masterPrisma, body, {
          requireOwnerEmailVerification: true,
        });
        if (!result.ownerEmailVerificationToken) {
          throw new Error("Missing owner email verification token");
        }
        const emailSent = await enviarCorreoVerificacionDueno(
          app,
          body.adminEmail,
          result.ownerEmailVerificationToken,
        );
        return reply.code(201).send({
          verificationRequired: true,
          emailSent,
          message: emailSent
            ? "Te enviamos un enlace para confirmar tu correo y activar la cuenta."
            : "Tu cuenta está pendiente de confirmación. Solicita que reenviemos el enlace.",
          tenant: {
            id: result.tenant.id,
            slug: result.tenant.slug,
            name: result.tenant.name,
            status: result.tenant.status,
            trialEndsAt: result.tenant.trialEndsAt,
            vertical: result.tenant.vertical,
            currencyDefault: result.tenant.currencyDefault,
          },
          subscription: {
            id: result.subscription.id,
            status: result.subscription.status,
            trialEnd: result.subscription.trialEnd,
          },
        });
      } catch (err) {
        if (handleErr(reply, err)) return;
        throw err;
      }
    },
  );

  app.post(
    "/auth/signup/verify-email",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const { token } = ownerEmailVerificationSchema.parse(req.body);
      try {
        const verified = await verificarCorreoDueno(app.masterPrisma, token);
        if (!verified) {
          return reply.code(400).send({
            statusCode: 400,
            error: "Bad Request",
            message: "El enlace no es válido, ya se usó o expiró. Solicita uno nuevo.",
          });
        }
        return { verified: true, message: "Correo confirmado. Ya puedes iniciar sesión." };
      } catch (err) {
        if (handleErr(reply, err)) return;
        throw err;
      }
    },
  );

  app.post(
    "/auth/signup/resend-verification",
    { config: { rateLimit: { max: 5, timeWindow: "10 minutes" } } },
    async (req) => {
      const body = resendOwnerEmailVerificationSchema.parse(req.body);
      const token = await reenviarVerificacionCorreoDueno(app.masterPrisma, body);
      if (token) await enviarCorreoVerificacionDueno(app, body.email, token);
      // Same response for pending, unknown, and already verified addresses.
      return {
        accepted: true,
        message:
          "Si hay una cuenta pendiente con esos datos, procesaremos la confirmación o enviaremos un nuevo enlace.",
      };
    },
  );

  app.post(
    "/auth/admin-tenant/login",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = loginAdminTenantSchema.parse(req.body);
      try {
        const principal = await loginAdminTenant(app.masterPrisma, body);
        const accessToken = await reply.jwtSign({
          sub: principal.id,
          email: principal.email,
          tenantId: principal.tenantId,
          tenantSlug: principal.tenantSlug,
          roleAdmin: principal.roleAdmin,
          kind: "admin_tenant",
        });
        return { accessToken, admin: principal };
      } catch (err) {
        if (handleErr(reply, err)) return;
        throw err;
      }
    },
  );
};

/**
 * Endpoints del admin del tenant para gestionar su cuenta SaaS.
 */
export const billingAdminTenantRoutes: FastifyPluginAsync = async (app) => {
  // Missing provider is an expected operational state, not an unhandled incident.
  app.setErrorHandler((err, _req, reply) => {
    if (handleErr(reply, err)) return;
    return reply.send(err);
  });

  // ADR 014 — sesión unificada: además del token admin_tenant, el token RBAC
  // del DUEÑO (rol "*") accede al billing de SU tenant, resuelto del propio
  // token (jamás de parámetros). Empleados con otros roles no pasan.
  app.addHook("preHandler", async (req, reply) => {
    try {
      await req.jwtVerify();
    } catch {
      return reply
        .code(401)
        .send({ statusCode: 401, error: "Unauthorized", message: "Token inválido o expirado" });
    }
    if (req.user.kind === "admin_tenant") {
      const admin = await app.masterPrisma.tenantUserAdmin.findUnique({
        where: { id: req.user.sub },
      });
      if (admin && !admin.archivedAt && admin.tenantId === req.user.tenantId) {
        if (!["GET", "HEAD"].includes(req.method) && admin.roleAdmin === "viewer")
          return reply
            .code(403)
            .send({ message: "Esta cuenta solo tiene acceso de consulta a facturación" });
        req.billingTenantId = admin.tenantId;
        return;
      }
    }
    if (req.user.kind === "tenant") {
      const tenant = await app.masterPrisma.tenant.findUnique({
        where: { slug: req.user.tenantSlug },
        select: { id: true },
      });
      if (tenant) {
        const user = await loadTenantUserById(req.user.sub, getTenantClient(req.user.tenantSlug));
        if (user?.isActive && buildTenantPrincipal(user, req.user.tenantSlug).isOwner) {
          req.billingTenantId = tenant.id;
          return;
        }
      }
    }
    return reply.code(401).send({
      statusCode: 401,
      error: "Unauthorized",
      message: "Se requiere sesión de admin del tenant o del dueño del negocio",
    });
  });

  app.get("/billing/me", async (req) => getBillingContext(app.masterPrisma, tenantIdFrom(req)));

  app.get("/billing/invoices", async (req) => listInvoices(app.masterPrisma, tenantIdFrom(req)));

  app.post("/billing/payment-methods", async (req, reply) => {
    const body = paymentMethodSchema.parse(req.body);
    const pm = await agregarPaymentMethod(app.masterPrisma, tenantIdFrom(req), body);
    return reply.code(201).send(pm);
  });

  app.post<{ Params: { id: string } }>(
    "/billing/invoices/:id/recover-payment",
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      return recuperarPagoInvoice(app.masterPrisma, tenantIdFrom(req), req.params.id);
    },
  );

  // Config pública que necesita el frontend para Stripe.js (la publishable NO es
  // secreta). Si no hay llave, el front muestra captura de tarjeta deshabilitada.
  app.get("/billing/stripe-config", async () => ({
    publishableKey: stripePublishableKey(),
  }));

  // SetupIntent para guardar una tarjeta (Stripe Elements confirma en el front).
  app.post("/billing/setup-intent", async (req) =>
    crearSetupIntentTenant(app.masterPrisma, tenantIdFrom(req)),
  );

  // Stripe Connect: onboarding para que el tenant cobre a SUS clientes.
  app.post("/billing/connect/onboard", async (req) =>
    iniciarOnboardingConnect(app.masterPrisma, tenantIdFrom(req)),
  );

  app.get("/billing/connect/status", async (req) =>
    estadoConnect(app.masterPrisma, tenantIdFrom(req)),
  );

  app.post("/billing/subscription/coupon", async (req, reply) => {
    const body = couponApplySchema.parse(req.body);
    try {
      return await aplicarCuponASubscripcion(app.masterPrisma, tenantIdFrom(req), body.code);
    } catch (err) {
      if (handleErr(reply, err)) return;
      throw err;
    }
  });

  app.post("/billing/subscription/change-plan", async (req, reply) => {
    const body = changePlanSchema.parse(req.body);
    try {
      return await cambiarPlan(app.masterPrisma, tenantIdFrom(req), body.planCode);
    } catch (err) {
      if (handleErr(reply, err)) return;
      throw err;
    }
  });
};

/**
 * Rutas mock (sin auth: simulan webhook del proveedor real). En producción el
 * proveedor real (Stripe/Conekta) firma el payload y se verifica antes.
 */
export const billingWebhookRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    "/billing/webhook",
    { config: { rateLimit: { max: 100, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = webhookSchema.parse(req.body);
      try {
        return await procesarWebhookPagoMock(app.masterPrisma, body.invoiceId);
      } catch (err) {
        if (handleErr(reply, err)) return;
        throw err;
      }
    },
  );
};

/**
 * Endpoints de operación de billing — solo admin GaesSoft. Disparan los workers
 * El scheduler en proceso los ejecuta cuando BILLING_SCHEDULER_ENABLED=true.
 */
export const billingAdminGaesSoftRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.authenticateAdmin);

  app.post("/admin/billing/run-trial-conversions", async () =>
    correrTrialConversions(app.masterPrisma),
  );

  app.post("/admin/billing/run-dunning", async () => correrDunningCiclo(app.masterPrisma));

  // Solo para demos/dev: encola N fallos en el cobro mock de un payment method.
  app.post("/admin/billing/mock-set-failures", async (req) => {
    const body = z
      .object({ paymentMethodId: z.string().min(1), fails: z.number().int().min(0).max(20) })
      .parse(req.body);
    setMockChargeFailures(body.paymentMethodId, body.fails);
    return { paymentMethodId: body.paymentMethodId, fails: body.fails };
  });
};
