import { type TenantPrismaClient, getTenantClient } from "@gaespos/db";
import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { burnPasswordTiming } from "../../lib/password-timing.js";
import { type NegocioDeCorreo, negociosDelCorreo } from "./directorio.js";
import {
  tenantLoginBodySchema,
  tenantMfaCodeSchema,
  tenantMfaDisableSchema,
  tenantRefreshBodySchema,
} from "./schemas.js";
import {
  type TenantPrincipal,
  buildTenantPrincipal,
  consumeTenantBackupCode,
  disableTenantMfa,
  enableTenantMfa,
  findTenantBySlug,
  generateTenantTotpSecret,
  loadTenantUserById,
  loadTenantUserForLogin,
  loadTenantUserMfa,
  recordTenantMfaStep,
  require2faParaUsuario,
  resetTenantBackupCodes,
  setTenantPendingSecret,
  tenantTotpKeyUri,
  updateLastLogin,
  verifyPassword,
  verifyTenantTotpStep,
} from "./service.js";

const MFA_TOKEN_TTL = "10m";
const MOBILE_REFRESH_TTL_DAYS = 30;
const hashMobileRefresh = (token: string) => createHash("sha256").update(token).digest("hex");

function unauthorized(reply: FastifyReply, message = "Credenciales inválidas") {
  return reply.code(401).send({ statusCode: 401, error: "Unauthorized", message });
}

const authTenantRoutes: FastifyPluginAsync = async (app) => {
  /** Arma la respuesta de sesión completa (access token + user + tenant). */
  async function issueSession(
    reply: FastifyReply,
    principal: TenantPrincipal,
    tenantSlug: string,
    sucursalId?: string,
    mobile = false,
  ) {
    await updateLastLogin(tenantSlug, principal.id, sucursalId);
    const accessToken = await reply.jwtSign({
      sub: principal.id,
      email: principal.email,
      tenantSlug: principal.tenantSlug,
      permissions: principal.isOwner ? ["*"] : principal.permissions,
      kind: "tenant",
    });
    const response = {
      accessToken,
      user: {
        id: principal.id,
        email: principal.email,
        nombre: principal.nombre,
        apellidos: principal.apellidos,
        tipoUsuario: principal.tipoUsuario,
        isOwner: principal.isOwner,
        roleCodes: principal.roleCodes,
        permissions: principal.isOwner ? ["*"] : principal.permissions,
      },
      tenant: { slug: tenantSlug },
    };
    if (!mobile) return response;
    const tenant = await app.masterPrisma.tenant.findUnique({ where: { slug: tenantSlug } });
    if (!tenant) throw new Error("Tenant no encontrado al crear sesión móvil");
    const refreshToken = randomBytes(32).toString("base64url");
    await app.masterPrisma.tenantMobileRefreshToken.create({
      data: {
        tokenHash: hashMobileRefresh(refreshToken),
        tenantId: tenant.id,
        userId: principal.id,
        expiresAt: new Date(Date.now() + MOBILE_REFRESH_TTL_DAYS * 86400000),
      },
    });
    return { ...response, refreshToken };
  }

  /** Carga el principal completo (roles/permisos) de un usuario por id. */
  async function loadPrincipalById(
    tenantPrisma: TenantPrismaClient,
    tenantSlug: string,
    userId: string,
  ): Promise<TenantPrincipal | null> {
    const u = await loadTenantUserById(userId, tenantPrisma);
    if (!u || !u.isActive) return null;
    return buildTenantPrincipal(u, tenantSlug);
  }

  /** Valida el token intermedio (kind tenant_mfa) y devuelve el contexto del usuario. */
  async function ctxFromMfaToken(req: FastifyRequest) {
    try {
      await req.jwtVerify();
    } catch {
      return null;
    }
    if (req.user.kind !== "tenant_mfa") return null;
    const tenantSlug = req.user.tenantSlug;
    const tenantPrisma = getTenantClient(tenantSlug);
    const user = await loadTenantUserMfa(tenantPrisma, { id: req.user.sub }, tenantSlug);
    if (!user || !user.isActive) return null;
    return { user, tenantSlug, tenantPrisma, mobile: req.user.clientType === "mobile" };
  }

  app.post(
    "/login",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = tenantLoginBodySchema.parse(req.body);

      let slug = body.tenantSlug;
      if (!slug) {
        const negocios = await negociosDelCorreo(body.email, app.masterPrisma);
        if (negocios.length === 0) {
          // Mismo tiempo y mismo mensaje que una contraseña incorrecta: si no,
          // este endpoint diría qué correos existen en la plataforma.
          await burnPasswordTiming(body.password);
          return unauthorized(reply);
        }
        // Una persona que trabaja en más de un negocio sí tiene que elegir.
        if (negocios.length > 1) {
          return reply.code(300).send({
            negocios: negocios.map((n: NegocioDeCorreo) => ({ slug: n.slug, nombre: n.nombre })),
            message: "Tu correo está en más de un negocio; elige con cuál entrar",
          });
        }
        slug = negocios[0]?.slug as string;
      }

      const tenant = await findTenantBySlug(slug, app.masterPrisma);
      if (!tenant || tenant.status === "cancelled") return unauthorized(reply);

      const tenantPrisma = getTenantClient(slug);
      const user = await loadTenantUserForLogin(body.email, tenantPrisma);
      if (!user || !user.isActive) {
        await burnPasswordTiming(body.password);
        return unauthorized(reply);
      }
      if (!(await verifyPassword(body.password, user.passwordHash))) return unauthorized(reply);

      const principal = buildTenantPrincipal(user, slug);
      const mfa = await loadTenantUserMfa(tenantPrisma, { id: user.id }, slug);
      const enrolado = Boolean(mfa?.mfaEnabled && mfa.mfaSecret && mfa.mfaVerifiedAt);
      const requerido = await require2faParaUsuario(
        tenantPrisma,
        tenant.vertical,
        principal.roleCodes,
      );

      if (enrolado || requerido) {
        // Keep the native-client intent inside the signed MFA challenge.
        const mfaToken = await reply.jwtSign(
          {
            sub: user.id,
            email: user.email,
            tenantSlug: slug,
            kind: "tenant_mfa",
            ...(body.clientType === "mobile" ? { clientType: "mobile" } : {}),
          },
          { expiresIn: MFA_TOKEN_TTL },
        );
        return enrolado ? { mfaRequired: true, mfaToken } : { mfaSetupRequired: true, mfaToken };
      }

      return issueSession(reply, principal, slug, body.sucursalId, body.clientType === "mobile");
    },
  );

  app.post(
    "/refresh",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = tenantRefreshBodySchema.parse(req.body);
      const storedHash = hashMobileRefresh(body.refreshToken);
      const tenant = await findTenantBySlug(body.tenantSlug, app.masterPrisma);
      if (!tenant || tenant.status === "cancelled")
        return unauthorized(reply, "Sesión móvil inválida");
      const stored = await app.masterPrisma.tenantMobileRefreshToken.findUnique({
        where: { tokenHash: storedHash },
      });
      if (
        !stored ||
        stored.tenantId !== tenant.id ||
        stored.revokedAt ||
        stored.expiresAt <= new Date()
      )
        return unauthorized(reply, "Sesión móvil expirada; inicia sesión con tu contraseña");
      const tenantPrisma = getTenantClient(body.tenantSlug);
      const principal = await loadPrincipalById(tenantPrisma, body.tenantSlug, stored.userId);
      if (!principal) return unauthorized(reply, "Usuario inactivo o inexistente");
      const nextToken = randomBytes(32).toString("base64url");
      const accessToken = await reply.jwtSign({
        sub: principal.id,
        email: principal.email,
        tenantSlug: principal.tenantSlug,
        permissions: principal.isOwner ? ["*"] : principal.permissions,
        kind: "tenant",
      });
      const rotated = await app.masterPrisma.$transaction(async (tx) => {
        const revoked = await tx.tenantMobileRefreshToken.updateMany({
          where: { id: stored.id, revokedAt: null, expiresAt: { gt: new Date() } },
          data: { revokedAt: new Date() },
        });
        if (revoked.count !== 1) return false;
        await tx.tenantMobileRefreshToken.create({
          data: {
            tokenHash: hashMobileRefresh(nextToken),
            tenantId: tenant.id,
            userId: principal.id,
            expiresAt: new Date(Date.now() + MOBILE_REFRESH_TTL_DAYS * 86400000),
          },
        });
        return true;
      });
      if (!rotated)
        return unauthorized(reply, "Sesión móvil ya utilizada; inicia sesión nuevamente");
      return {
        accessToken,
        refreshToken: nextToken,
        user: {
          id: principal.id,
          email: principal.email,
          nombre: principal.nombre,
          apellidos: principal.apellidos,
          tipoUsuario: principal.tipoUsuario,
          isOwner: principal.isOwner,
          roleCodes: principal.roleCodes,
          permissions: principal.isOwner ? ["*"] : principal.permissions,
        },
        tenant: { slug: body.tenantSlug },
      };
    },
  );

  app.post("/mobile-logout", async (req) => {
    const body = tenantRefreshBodySchema.safeParse(req.body);
    if (body.success) {
      await app.masterPrisma.tenantMobileRefreshToken.updateMany({
        where: {
          tokenHash: hashMobileRefresh(body.data.refreshToken),
          tenant: { slug: body.data.tenantSlug },
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      });
    }
    return { ok: true };
  });

  // Enrolamiento durante el login (forzado por política): genera el secret.
  app.post(
    "/mfa/setup",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const ctx = await ctxFromMfaToken(req);
      if (!ctx) return unauthorized(reply, "Token MFA inválido");
      if (ctx.user.mfaEnabled && ctx.user.mfaVerifiedAt) {
        return reply
          .code(409)
          .send({ statusCode: 409, error: "Conflict", message: "MFA ya configurado" });
      }
      const secret = generateTenantTotpSecret();
      await setTenantPendingSecret(ctx.tenantPrisma, ctx.user.id, secret, ctx.tenantSlug);
      return { secret, otpauthUrl: tenantTotpKeyUri(ctx.user.email, ctx.tenantSlug, secret) };
    },
  );

  // Confirma el código del enrolamiento → activa MFA → sesión + códigos de respaldo.
  app.post(
    "/mfa/activate",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const ctx = await ctxFromMfaToken(req);
      if (!ctx) return unauthorized(reply, "Token MFA inválido");
      const { code } = tenantMfaCodeSchema.parse(req.body);
      const activateStep = ctx.user.mfaSecret
        ? verifyTenantTotpStep(code, ctx.user.mfaSecret)
        : null;
      if (activateStep === null) {
        return unauthorized(reply, "Código incorrecto");
      }
      const backupCodes = await enableTenantMfa(ctx.tenantPrisma, ctx.user.id, activateStep);
      const principal = await loadPrincipalById(ctx.tenantPrisma, ctx.tenantSlug, ctx.user.id);
      if (!principal) return unauthorized(reply);
      const session = await issueSession(reply, principal, ctx.tenantSlug, undefined, ctx.mobile);
      return { ...session, backupCodes };
    },
  );

  // Logins siguientes (ya enrolado): verifica TOTP o un código de respaldo → sesión.
  app.post(
    "/mfa/verify",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const ctx = await ctxFromMfaToken(req);
      if (!ctx) return unauthorized(reply, "Token MFA inválido");
      const { code } = tenantMfaCodeSchema.parse(req.body);
      const enrolado = Boolean(ctx.user.mfaEnabled && ctx.user.mfaSecret && ctx.user.mfaVerifiedAt);
      if (!enrolado) return unauthorized(reply, "MFA no configurado");
      const totpStep = ctx.user.mfaSecret ? verifyTenantTotpStep(code, ctx.user.mfaSecret) : null;
      const totpOk =
        totpStep !== null && (ctx.user.mfaLastStep === null || totpStep > ctx.user.mfaLastStep);
      const backupOk = !totpOk && (await consumeTenantBackupCode(ctx.tenantPrisma, ctx.user, code));
      if (!totpOk && !backupOk) return unauthorized(reply, "Código incorrecto");
      if (totpOk && totpStep !== null) {
        await recordTenantMfaStep(ctx.tenantPrisma, ctx.user.id, totpStep);
      }
      const principal = await loadPrincipalById(ctx.tenantPrisma, ctx.tenantSlug, ctx.user.id);
      if (!principal) return unauthorized(reply);
      return issueSession(reply, principal, ctx.tenantSlug, undefined, ctx.mobile);
    },
  );

  // ───── Self-service (sesión activa): activar/desactivar el 2FA propio ─────

  app.get("/mfa/estado", { preHandler: app.authenticateTenant }, async (req, reply) => {
    if (req.user.kind !== "tenant") return unauthorized(reply);
    const tenantSlug = req.user.tenantSlug;
    const tenantPrisma = getTenantClient(tenantSlug);
    const mfa = await loadTenantUserMfa(tenantPrisma, { id: req.user.sub }, tenantSlug);
    if (!mfa) return unauthorized(reply);
    const principal = await loadPrincipalById(tenantPrisma, tenantSlug, req.user.sub);
    const tenant = await findTenantBySlug(tenantSlug, app.masterPrisma);
    const requerido = await require2faParaUsuario(
      tenantPrisma,
      tenant?.vertical ?? null,
      principal?.roleCodes ?? [],
    );
    return {
      enabled: Boolean(mfa.mfaEnabled && mfa.mfaVerifiedAt),
      backupCodesRestantes: mfa.mfaBackupCodes.length,
      requerido,
    };
  });

  app.post("/mfa/enroll", { preHandler: app.authenticateTenant }, async (req, reply) => {
    if (req.user.kind !== "tenant") return unauthorized(reply);
    const tenantPrisma = getTenantClient(req.user.tenantSlug);
    const mfa = await loadTenantUserMfa(tenantPrisma, { id: req.user.sub }, req.user.tenantSlug);
    if (!mfa) return unauthorized(reply);
    if (mfa.mfaEnabled && mfa.mfaVerifiedAt) {
      return reply
        .code(409)
        .send({ statusCode: 409, error: "Conflict", message: "MFA ya está activo" });
    }
    const secret = generateTenantTotpSecret();
    await setTenantPendingSecret(tenantPrisma, req.user.sub, secret, req.user.tenantSlug);
    return { secret, otpauthUrl: tenantTotpKeyUri(mfa.email, req.user.tenantSlug, secret) };
  });

  app.post("/mfa/enroll/confirm", { preHandler: app.authenticateTenant }, async (req, reply) => {
    if (req.user.kind !== "tenant") return unauthorized(reply);
    const tenantPrisma = getTenantClient(req.user.tenantSlug);
    const { code } = tenantMfaCodeSchema.parse(req.body);
    const mfa = await loadTenantUserMfa(tenantPrisma, { id: req.user.sub }, req.user.tenantSlug);
    const confirmStep = mfa?.mfaSecret ? verifyTenantTotpStep(code, mfa.mfaSecret) : null;
    if (confirmStep === null) {
      return unauthorized(reply, "Código incorrecto");
    }
    const backupCodes = await enableTenantMfa(tenantPrisma, req.user.sub, confirmStep);
    return { backupCodes };
  });

  app.post("/mfa/disable", { preHandler: app.authenticateTenant }, async (req, reply) => {
    if (req.user.kind !== "tenant") return unauthorized(reply);
    const tenantSlug = req.user.tenantSlug;
    const tenantPrisma = getTenantClient(tenantSlug);
    const { password } = tenantMfaDisableSchema.parse(req.body);
    const u = await tenantPrisma.usuario.findUnique({
      where: { id: req.user.sub },
      select: { passwordHash: true },
    });
    if (!u || !(await verifyPassword(password, u.passwordHash))) {
      return unauthorized(reply, "Contraseña incorrecta");
    }
    const principal = await loadPrincipalById(tenantPrisma, tenantSlug, req.user.sub);
    const tenant = await findTenantBySlug(tenantSlug, app.masterPrisma);
    const requerido = await require2faParaUsuario(
      tenantPrisma,
      tenant?.vertical ?? null,
      principal?.roleCodes ?? [],
    );
    if (requerido) {
      return reply.code(409).send({
        statusCode: 409,
        error: "Conflict",
        message: "Tu negocio exige 2FA para tu rol; no puedes desactivarlo.",
      });
    }
    await disableTenantMfa(tenantPrisma, req.user.sub);
    return { ok: true };
  });

  app.post(
    "/mfa/backup-codes/regenerate",
    { preHandler: app.authenticateTenant },
    async (req, reply) => {
      if (req.user.kind !== "tenant") return unauthorized(reply);
      const tenantPrisma = getTenantClient(req.user.tenantSlug);
      const { code } = tenantMfaCodeSchema.parse(req.body);
      const mfa = await loadTenantUserMfa(tenantPrisma, { id: req.user.sub }, req.user.tenantSlug);
      const regenStep =
        mfa?.mfaEnabled && mfa.mfaSecret ? verifyTenantTotpStep(code, mfa.mfaSecret) : null;
      const regenOk =
        regenStep !== null && (mfa?.mfaLastStep == null || regenStep > mfa.mfaLastStep);
      if (!mfa || !regenOk || regenStep === null) {
        return unauthorized(reply, "Código incorrecto");
      }
      await recordTenantMfaStep(tenantPrisma, req.user.sub, regenStep);
      const backupCodes = await resetTenantBackupCodes(tenantPrisma, req.user.sub);
      return { backupCodes };
    },
  );

  app.get("/me", { preHandler: app.authenticateTenant }, async (req, reply) => {
    if (req.user.kind !== "tenant") {
      return reply
        .code(401)
        .send({ statusCode: 401, error: "Unauthorized", message: "Token inválido" });
    }
    const tenantPrisma = getTenantClient(req.user.tenantSlug);
    const principal = await loadPrincipalById(tenantPrisma, req.user.tenantSlug, req.user.sub);
    if (!principal) {
      return reply.code(401).send({
        statusCode: 401,
        error: "Unauthorized",
        message: "Usuario no encontrado o inactivo",
      });
    }
    return {
      id: principal.id,
      email: principal.email,
      nombre: principal.nombre,
      apellidos: principal.apellidos,
      tipoUsuario: principal.tipoUsuario,
      isOwner: principal.isOwner,
      tenantSlug: principal.tenantSlug,
      roleCodes: principal.roleCodes,
      permissions: principal.isOwner ? ["*"] : principal.permissions,
    };
  });
};

export default authTenantRoutes;
