import {
  ApiError,
  type StaffUser,
  loginTenant,
  logoutTenantMobile,
  refreshTenantMobileSession,
  verifyTenantMfa,
} from "@gaespos/api-client";
import * as LocalAuth from "expo-local-authentication";
import { create } from "zustand";
import { BIOMETRIA_KEY, REFRESH_TOKEN_KEY, TENANT_KEY, TOKEN_KEY } from "../config";
import { authApi, invalidateSessionRequests, setUnauthorizedHandler } from "./api";
import { secureStorage } from "./storage";

type Status = "loading" | "signedOut" | "mfa" | "signedIn" | "unverified";
interface AuthState {
  status: Status;
  user: StaffUser | null;
  tenantSlug: string | null;
  mfaToken: string | null;
  error: string | null;
  biometriaActiva: boolean;
  biometriaDisponible: boolean;
  restore: () => Promise<void>;
  loginWithBiometrics: () => Promise<void>;
  setBiometria: (on: boolean) => Promise<boolean>;
  login: (email: string, password: string) => Promise<void>;
  submitMfa: (code: string) => Promise<void>;
  logout: () => Promise<void>;
}
class InvalidSession extends Error {}
async function loadIdentityWithRefresh(
  token: string,
  tenant: string,
  refreshToken: string | null,
): Promise<{ user: StaffUser; accessToken: string; refreshToken: string | null }> {
  try {
    return { user: await loadIdentity(token, tenant), accessToken: token, refreshToken };
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401 || !refreshToken) throw error;
  }
  try {
    const refreshed = await refreshTenantMobileSession(authApi, tenant, refreshToken);
    if (!refreshed.accessToken || !refreshed.refreshToken) throw new InvalidSession("Refresh inválido");
    if (refreshed.tenant.slug !== tenant) throw new InvalidSession("Tenant de refresh inválido");
    return {
      user: parseIdentity({ ...refreshed.user, tenantSlug: refreshed.tenant.slug }, tenant),
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
    };
  } catch (error) {
    if (error instanceof ApiError && [401, 403].includes(error.status))
      throw new InvalidSession("La sesión renovable ya no es válida");
    throw error;
  }
}
async function hasAvailableBiometrics(): Promise<boolean> {
  try {
    return (await LocalAuth.hasHardwareAsync()) && (await LocalAuth.isEnrolledAsync());
  } catch {
    return false;
  }
}
function parseIdentity(value: StaffUser & { tenantSlug: string }, tenant: string): StaffUser {
  if (
    !value ||
    typeof value.id !== "string" ||
    typeof value.nombre !== "string" ||
    typeof value.email !== "string" ||
    typeof value.isOwner !== "boolean" ||
    !Array.isArray(value.permissions) ||
    !value.permissions.every((p) => typeof p === "string") ||
    !Array.isArray(value.roleCodes) ||
    !value.roleCodes.every((r) => typeof r === "string") ||
    value.tenantSlug !== tenant
  ) throw new InvalidSession("La identidad no corresponde al negocio guardado");
  return {
    id: value.id,
    email: value.email,
    nombre: value.nombre,
    apellidos: value.apellidos ?? null,
    tipoUsuario: value.tipoUsuario,
    isOwner: value.isOwner,
    permissions: value.permissions,
    roleCodes: value.roleCodes,
  };
}
async function loadIdentity(token: string, tenant: string): Promise<StaffUser> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const value = await authApi.get<StaffUser & { tenantSlug: string }>("/auth/tenant/me", {
      token,
      signal: controller.signal,
    });
    return parseIdentity(value, tenant);
  } finally {
    clearTimeout(timer);
  }
}
const signedOut = {
  status: "signedOut" as const,
  user: null,
  tenantSlug: null,
  mfaToken: null,
  biometriaActiva: false,
};
export const useAuth = create<AuthState>((set, get) => {
  let operation = 0;
  let writes = Promise.resolve();
  const serialize = (action: () => Promise<void>) => {
    writes = writes.catch(() => undefined).then(action);
    return writes;
  };
  const clearSession = async () => {
    await Promise.all(
      [TOKEN_KEY, REFRESH_TOKEN_KEY, TENANT_KEY].map((key) => secureStorage.delete(key)),
    );
  };
  const requirePassword = async (attempt: number, message: string) => {
    const biometriaDisponible = await hasAvailableBiometrics();
    if (attempt !== operation) return;
    await serialize(async () => {
      if (attempt !== operation) return;
      await clearSession();
    });
    if (attempt === operation)
      set({ ...signedOut, biometriaDisponible, error: message });
  };
  const accept = async (
    token: string,
    tenant: string,
    attempt: number,
    refreshToken: string | null = null,
  ) => {
    const user = await loadIdentity(token, tenant);
    if (attempt !== operation) return;
    const biometriaDisponible = await hasAvailableBiometrics();
    if (attempt !== operation) return;
    await serialize(async () => {
      if (attempt !== operation) return;
      try {
        await clearSession();
        await secureStorage.set(TENANT_KEY, tenant);
        await secureStorage.set(TOKEN_KEY, token);
        if (refreshToken) await secureStorage.set(REFRESH_TOKEN_KEY, refreshToken);
      } catch (error) {
        await clearSession();
        throw error;
      }
    });
    if (attempt === operation) {
      const biometriaActiva =
        (await secureStorage.get(BIOMETRIA_KEY)) === "1" && biometriaDisponible;
      if (attempt === operation)
        set({
          status: "signedIn",
          user,
          tenantSlug: tenant,
          mfaToken: null,
          biometriaDisponible,
          biometriaActiva,
        });
    }
  };
  setUnauthorizedHandler(async () => {
    // A 401 from an ordinary request may only mean that the short access JWT
    // expired. Preserve the renewable session so the next biometric unlock can
    // rotate it; explicit logout still revokes the refresh token.
    ++operation;
    invalidateSessionRequests();
    set({ ...signedOut, biometriaActiva: (await secureStorage.get(BIOMETRIA_KEY)) === "1" });
  });
  return {
    ...signedOut,
    status: "loading",
    error: null,
    biometriaDisponible: false,
    restore: async () => {
      const attempt = ++operation;
      invalidateSessionRequests();
      set({ ...signedOut, status: "loading", error: null });
      try {
        await writes;
        let token = await secureStorage.get(TOKEN_KEY);
        let refreshToken = await secureStorage.get(REFRESH_TOKEN_KEY);
        const tenant = await secureStorage.get(TENANT_KEY);
        if (attempt !== operation) return;
        if (!token || !tenant) {
          if (!token && !refreshToken && !tenant) {
            const biometriaDisponible = await hasAvailableBiometrics();
            if (attempt !== operation) return;
            await serialize(async () => {
              if (attempt !== operation) return;
              await clearSession();
            });
            if (attempt === operation) set({ ...signedOut, biometriaDisponible, error: null });
            return;
          }
          await requirePassword(
            attempt,
            "La sesión guardada ya no está disponible. Entra con tu contraseña para continuar.",
          );
          return;
        }
        const available = await hasAvailableBiometrics();
        const preference = (await secureStorage.get(BIOMETRIA_KEY)) === "1";
        if (attempt !== operation) return;
        set({ biometriaDisponible: available, biometriaActiva: preference && available });
        if (preference) {
          if (!available) {
            set({
              ...signedOut,
              error:
                "La huella no está disponible. Entra con tu contraseña y vuelve a activarla en Seguridad.",
            });
            return;
          }
          const result = await LocalAuth.authenticateAsync({
            promptMessage: "Desbloquea GaesSoft",
            cancelLabel: "Usar contraseña",
          });
          if (attempt !== operation) return;
          if (!result.success) {
            set({
              ...signedOut,
              biometriaDisponible: available,
              biometriaActiva: true,
              error: "No se confirmó la huella. Inténtalo de nuevo o entra con tu contraseña.",
            });
            return;
          }
        }
        const verified = await loadIdentityWithRefresh(token, tenant, refreshToken);
        token = verified.accessToken;
        refreshToken = verified.refreshToken;
        if (attempt === operation) {
          if (token !== (await secureStorage.get(TOKEN_KEY))) {
            await serialize(async () => {
              if (attempt !== operation) return;
              await secureStorage.set(TOKEN_KEY, token as string);
              if (refreshToken) await secureStorage.set(REFRESH_TOKEN_KEY, refreshToken);
            });
          }
          const biometriaDisponible = await hasAvailableBiometrics();
          set({
            status: "signedIn",
            user: verified.user,
            tenantSlug: tenant,
            biometriaDisponible,
            biometriaActiva: (await secureStorage.get(BIOMETRIA_KEY)) === "1" && biometriaDisponible,
          });
        }
      } catch (error) {
        if (attempt !== operation) return;
        if (
          error instanceof InvalidSession ||
          (error instanceof ApiError && [401, 403].includes(error.status))
        ) {
          await requirePassword(
            attempt,
            "La sesión guardada venció. Entra con tu contraseña; después podrás seguir usando la huella.",
          );
        } else
          set({
            ...signedOut,
            status: "unverified",
            error:
              "No pudimos verificar tu sesión. Tu sesión sigue guardada; revisa la conexión y reintenta.",
          });
      }
    },
    loginWithBiometrics: async () => {
      const attempt = ++operation;
      invalidateSessionRequests();
      set({ ...signedOut, status: "loading", error: null });
      try {
        await writes;
        const [token, tenant, preference, refreshToken] = await Promise.all([
          secureStorage.get(TOKEN_KEY),
          secureStorage.get(TENANT_KEY),
          secureStorage.get(BIOMETRIA_KEY),
          secureStorage.get(REFRESH_TOKEN_KEY),
        ]);
        if (attempt !== operation) return;
        if (!token || !tenant || preference !== "1") {
          set({
            ...signedOut,
            error: "Entra con tu contraseña y activa la huella en Cuenta > Seguridad.",
          });
          return;
        }
        const available = await hasAvailableBiometrics();
        if (attempt !== operation) return;
        if (!available) {
          set({
            ...signedOut,
            error: "No hay una huella configurada en este teléfono. Entra con tu contraseña.",
          });
          return;
        }
        set({ biometriaDisponible: true, biometriaActiva: true });
        const result = await LocalAuth.authenticateAsync({
          promptMessage: "Entra a GaesSoft con tu huella",
          cancelLabel: "Usar contraseña",
        });
        if (attempt !== operation) return;
        if (!result.success) {
          set({
            ...signedOut,
            biometriaDisponible: true,
            biometriaActiva: true,
            error: "No se confirmó la huella. Inténtalo de nuevo o entra con tu contraseña.",
          });
          return;
        }
        const verified = await loadIdentityWithRefresh(token, tenant, refreshToken);
        if (verified.accessToken !== token) {
          await serialize(async () => {
            if (attempt !== operation) return;
            await secureStorage.set(TOKEN_KEY, verified.accessToken);
            if (verified.refreshToken)
              await secureStorage.set(REFRESH_TOKEN_KEY, verified.refreshToken);
          });
        }
        if (attempt === operation)
          set({
            status: "signedIn",
            user: verified.user,
            tenantSlug: tenant,
            mfaToken: null,
            error: null,
            biometriaDisponible: true,
            biometriaActiva: true,
          });
      } catch (error) {
        if (attempt !== operation) return;
        if (
          error instanceof InvalidSession ||
          (error instanceof ApiError && [401, 403].includes(error.status))
        ) {
          await requirePassword(
            attempt,
            "La sesión guardada venció. Entra con tu contraseña; después podrás seguir usando la huella.",
          );
          return;
        }
        const available = await hasAvailableBiometrics();
        if (attempt !== operation) return;
        set({
          ...signedOut,
          biometriaDisponible: available,
          biometriaActiva: true,
          error: "No pudimos verificar tu sesión. Revisa tu conexión o entra con tu contraseña.",
        });
      }
    },
    setBiometria: async (on) => {
      const attempt = operation;
      if (get().status !== "signedIn") return false;
      try {
        const available = await hasAvailableBiometrics();
        if (on && !available) return false;
        if (on) {
          const result = await LocalAuth.authenticateAsync({
            promptMessage: "Confirma tu huella / Face ID",
            cancelLabel: "Cancelar",
          });
          if (!result.success) return false;
        }
        if (attempt !== operation) return false;
        await serialize(async () => {
          if (attempt === operation) await secureStorage.set(BIOMETRIA_KEY, on ? "1" : "0");
        });
        if (attempt !== operation) return false;
        set({ biometriaActiva: on, biometriaDisponible: available });
        return true;
      } catch {
        return false;
      }
    },
    // El negocio ya no se pide: el servidor lo resuelve por el correo y lo
    // devuelve en la sesión.
    login: async (email, password) => {
      const attempt = ++operation;
      invalidateSessionRequests();
      set({ ...signedOut, error: null });
      try {
        await serialize(clearSession);
        if (attempt !== operation) return;
        const result = await loginTenant(authApi, { email, password }, "mobile");
        if (attempt !== operation) return;
        if (result.kind === "mfa") {
          set({ status: "mfa", mfaToken: result.mfaToken });
          return;
        }
        await accept(
          result.session.accessToken,
          result.session.tenant.slug,
          attempt,
          result.session.refreshToken ?? null,
        );
      } catch (error) {
        if (attempt === operation)
          set({ error: error instanceof Error ? error.message : "No se pudo iniciar sesión" });
      }
    },
    submitMfa: async (code) => {
      const { mfaToken } = get();
      if (!mfaToken) return;
      const attempt = ++operation;
      invalidateSessionRequests();
      set({ error: null });
      try {
        const session = await verifyTenantMfa(authApi, mfaToken, code);
        await accept(session.accessToken, session.tenant.slug, attempt, session.refreshToken ?? null);
      } catch (error) {
        if (attempt === operation)
          set({ error: error instanceof Error ? error.message : "Código incorrecto" });
      }
    },
    logout: async () => {
      const [tenant, refreshToken] = await Promise.all([
        secureStorage.get(TENANT_KEY),
        secureStorage.get(REFRESH_TOKEN_KEY),
      ]);
      ++operation;
      invalidateSessionRequests();
      set({ ...signedOut, error: null });
      if (tenant && refreshToken) {
        try {
          await logoutTenantMobile(authApi, tenant, refreshToken);
        } catch {
          // Local logout must complete even when offline.
        }
      }
      // Logging out revokes the session, but the biometric toggle is only a
      // local preference. Keep it so it is still enabled after the next
      // password login; no credential or session token survives logout.
      await serialize(clearSession);
    },
  };
});
