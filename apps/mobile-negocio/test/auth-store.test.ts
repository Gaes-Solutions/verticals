import { ApiError, NetworkError } from "@gaespos/api-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  values: new Map<string, string>(),
  authenticate: vi.fn(),
  hardware: vi.fn(),
  unauthorized: vi.fn(),
  unauthorizedHandler: null as null | (() => Promise<void>),
}));
vi.mock("../src/config", () => ({
  TOKEN_KEY: "token",
  TENANT_KEY: "tenant",
  BIOMETRIA_KEY: "bio",
  REFRESH_TOKEN_KEY: "refresh",
}));
vi.mock("../src/lib/api", () => ({
  authApi: { get: mocks.get, post: mocks.post },
  invalidateSessionRequests: vi.fn(),
  setUnauthorizedHandler: (handler: () => Promise<void>) => {
    mocks.unauthorizedHandler = handler;
  },
}));
vi.mock("../src/lib/storage", () => ({
  secureStorage: {
    get: async (key: string) => mocks.values.get(key) ?? null,
    set: async (key: string, value: string) => {
      mocks.values.set(key, value);
    },
    delete: async (key: string) => {
      mocks.values.delete(key);
    },
  },
}));
vi.mock("expo-local-authentication", () => ({
  hasHardwareAsync: mocks.hardware,
  isEnrolledAsync: async () => true,
  authenticateAsync: mocks.authenticate,
}));
import { useAuth } from "../src/lib/auth-store";
const identity = {
  id: "u1",
  tenantSlug: "a",
  nombre: "Cajero",
  email: "test@example.test",
  apellidos: null,
  tipoUsuario: "empleado",
  isOwner: false,
  permissions: ["ventas.leer"],
  roleCodes: ["cajero"],
};
beforeEach(async () => {
  await useAuth.getState().logout();
  mocks.values.clear();
  mocks.get.mockReset();
  mocks.post.mockReset();
  mocks.hardware.mockResolvedValue(true);
  mocks.authenticate.mockReset();
  mocks.authenticate.mockResolvedValue({ success: true });
  mocks.values.set("token", "stored");
  mocks.values.set("tenant", "a");
});
describe("verified business restoration", () => {
  it("detects biometrics immediately after a password login", async () => {
    mocks.post.mockResolvedValue({
      accessToken: "new-token",
      user: identity,
      tenant: { slug: "a" },
    });
    mocks.get.mockResolvedValue(identity);

    await useAuth.getState().login("test@example.test", "secret");

    expect(useAuth.getState().status).toBe("signedIn");
    expect(useAuth.getState().biometriaDisponible).toBe(true);
  });

  it("keeps biometrics through a password plus 2FA login and restores with fingerprint", async () => {
    mocks.values.set("bio", "1");
    mocks.post.mockResolvedValueOnce({ mfaRequired: true, mfaToken: "mfa-challenge" });
    await useAuth.getState().login("test@example.test", "secret");
    expect(useAuth.getState().status).toBe("mfa");

    mocks.post.mockResolvedValueOnce({
      accessToken: "mfa-access",
      refreshToken: "mfa-refresh",
      user: identity,
      tenant: { slug: "a" },
    });
    mocks.get.mockResolvedValue(identity);
    await useAuth.getState().submitMfa("123456");

    expect(useAuth.getState().status).toBe("signedIn");
    expect(useAuth.getState().biometriaActiva).toBe(true);
    expect(mocks.values.get("refresh")).toBe("mfa-refresh");

    await useAuth.getState().restore();
    expect(useAuth.getState().status).toBe("signedIn");
    expect(mocks.authenticate).toHaveBeenCalledWith(
      expect.objectContaining({ promptMessage: "Desbloquea GaesSoft" }),
    );
  });

  it("restores identity and fresh permissions only after me validates tenant", async () => {
    mocks.get.mockResolvedValue(identity);
    await useAuth.getState().restore();
    expect(useAuth.getState().status).toBe("signedIn");
    expect(useAuth.getState().user?.permissions).toEqual(["ventas.leer"]);
    expect(useAuth.getState().tenantSlug).toBe("a");
    expect(mocks.get).toHaveBeenCalledWith(
      "/auth/tenant/me",
      expect.objectContaining({ token: "stored" }),
    );
  });
  it.each([new NetworkError(), new ApiError(503, "Unavailable")])(
    "retains token but blocks the app on transient error",
    async (error) => {
      mocks.get.mockRejectedValueOnce(error);
      await useAuth.getState().restore();
      expect(useAuth.getState().status).toBe("unverified");
      expect(useAuth.getState().user).toBeNull();
      expect(mocks.values.get("token")).toBe("stored");
      mocks.get.mockResolvedValueOnce(identity);
      await useAuth.getState().restore();
      expect(useAuth.getState().status).toBe("signedIn");
    },
  );
  it.each([401, 403])("clears invalid credentials on status %s", async (status) => {
    mocks.get.mockRejectedValue(new ApiError(status, "Invalid"));
    await useAuth.getState().restore();
    expect(useAuth.getState().status).toBe("signedOut");
    expect(mocks.values.size).toBe(0);
  });
  it.each([{ ...identity, tenantSlug: "b" }, { ...identity, permissions: null }, null])(
    "rejects malformed or foreign identity",
    async (value) => {
      mocks.get.mockResolvedValue(value);
      await useAuth.getState().restore();
      expect(useAuth.getState().status).toBe("signedOut");
      expect(useAuth.getState().user).toBeNull();
      expect(mocks.values.size).toBe(0);
    },
  );
  it("logout wins over a delayed identity response", async () => {
    let complete!: (value: typeof identity) => void;
    mocks.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const pending = useAuth.getState().restore();
    await vi.waitFor(() => expect(mocks.get).toHaveBeenCalled());
    await useAuth.getState().logout();
    complete(identity);
    await pending;
    expect(useAuth.getState().status).toBe("signedOut");
    expect(useAuth.getState().user).toBeNull();
    expect(mocks.values.size).toBe(0);
  });
  it("biometric cancellation does not authorize a stored token", async () => {
    mocks.values.set("bio", "1");
    mocks.authenticate.mockResolvedValue({ success: false });
    await useAuth.getState().restore();
    expect(useAuth.getState().status).toBe("signedOut");
    expect(useAuth.getState().biometriaActiva).toBe(true);
    expect(useAuth.getState().biometriaDisponible).toBe(true);
    expect(mocks.get).not.toHaveBeenCalled();
  });
  it("allows retrying a canceled biometric login from the login screen", async () => {
    mocks.values.set("bio", "1");
    mocks.authenticate.mockResolvedValue({ success: false });
    await useAuth.getState().restore();
    expect(useAuth.getState().status).toBe("signedOut");

    mocks.authenticate.mockResolvedValueOnce({ success: true });
    mocks.get.mockResolvedValue(identity);
    await useAuth.getState().loginWithBiometrics();

    expect(useAuth.getState().status).toBe("signedIn");
    expect(useAuth.getState().tenantSlug).toBe("a");
    expect(mocks.get).toHaveBeenCalledWith(
      "/auth/tenant/me",
      expect.objectContaining({ token: "stored" }),
    );
  });
  it("renews an expired access token after biometric approval", async () => {
    mocks.values.set("bio", "1");
    mocks.values.set("refresh", "refresh-old");
    mocks.get.mockRejectedValueOnce(new ApiError(401, "Expired"));
    mocks.post.mockResolvedValue({
      accessToken: "access-new",
      refreshToken: "refresh-new",
      user: identity,
      tenant: { slug: "a" },
    });

    await useAuth.getState().loginWithBiometrics();

    expect(useAuth.getState().status).toBe("signedIn");
    expect(useAuth.getState().user?.id).toBe("u1");
    expect(mocks.values.get("token")).toBe("access-new");
    expect(mocks.values.get("refresh")).toBe("refresh-new");
    expect(mocks.values.get("bio")).toBe("1");
    expect(mocks.post).toHaveBeenCalledWith(
      "/auth/tenant/refresh",
      { tenantSlug: "a", refreshToken: "refresh-old" },
      { auth: false },
    );
  });
  it("keeps biometric preference when an old install has no refresh token", async () => {
    mocks.values.set("bio", "1");
    mocks.get.mockRejectedValueOnce(new ApiError(401, "Expired"));
    await useAuth.getState().restore();

    expect(useAuth.getState().status).toBe("signedOut");
    expect(useAuth.getState().biometriaActiva).toBe(false);
    expect(mocks.values.get("bio")).toBe("1");
    expect(mocks.values.has("token")).toBe(false);

    mocks.post.mockResolvedValue({
      accessToken: "fresh-token",
      refreshToken: "fresh-refresh",
      user: identity,
      tenant: { slug: "a" },
    });
    mocks.get.mockResolvedValue(identity);
    await useAuth.getState().login("test@example.test", "secret");

    expect(useAuth.getState().status).toBe("signedIn");
    expect(useAuth.getState().biometriaActiva).toBe(true);
    expect(mocks.values.get("bio")).toBe("1");
    expect(mocks.values.get("refresh")).toBe("fresh-refresh");
  });
  it("keeps the renewable session after an ordinary request receives 401", async () => {
    mocks.values.set("bio", "1");
    mocks.values.set("refresh", "refresh-old");
    const handler = mocks.unauthorizedHandler;
    expect(handler).toBeTypeOf("function");
    await handler?.();
    expect(useAuth.getState().status).toBe("signedOut");
    expect(mocks.values.get("refresh")).toBe("refresh-old");
    expect(mocks.values.get("bio")).toBe("1");
  });
  it("does not offer biometric login without an explicitly stored preference", async () => {
    await useAuth.getState().loginWithBiometrics();
    expect(useAuth.getState().status).toBe("signedOut");
    expect(mocks.authenticate).not.toHaveBeenCalled();
    expect(mocks.get).not.toHaveBeenCalled();
  });
  it("unavailable biometric hardware does not bypass an enabled lock", async () => {
    mocks.values.set("bio", "1");
    mocks.hardware.mockResolvedValue(false);
    await useAuth.getState().restore();
    expect(useAuth.getState().status).toBe("signedOut");
    expect(mocks.get).not.toHaveBeenCalled();
  });
  it("missing tenant never authorizes the token alone", async () => {
    mocks.values.delete("tenant");
    await useAuth.getState().restore();
    expect(useAuth.getState().status).toBe("signedOut");
    expect(useAuth.getState().error).toContain("sesión guardada");
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.values.size).toBe(0);
  });
  it("a clean install shows the login without a misleading expired-session warning", async () => {
    mocks.values.clear();
    await useAuth.getState().restore();

    expect(useAuth.getState().status).toBe("signedOut");
    expect(useAuth.getState().error).toBeNull();
    expect(useAuth.getState().user).toBeNull();
    expect(mocks.get).not.toHaveBeenCalled();
  });
});

it("an expired restore cannot overwrite a subsequent login", async () => {
  let rejectRestore!: (error: Error) => void;
  mocks.get.mockImplementationOnce(
    () => new Promise((_, reject) => {
      rejectRestore = reject;
    }),
  );
  mocks.get.mockResolvedValueOnce(identity);
  mocks.post.mockResolvedValue({
    accessToken: "new-token",
    refreshToken: "new-refresh",
    user: identity,
    tenant: { slug: "a" },
  });

  const pendingRestore = useAuth.getState().restore();
  await vi.waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));
  await useAuth.getState().login("test@example.test", "secret");
  rejectRestore(new ApiError(401, "Invalid"));
  await pendingRestore;

  expect(useAuth.getState().status).toBe("signedIn");
  expect(useAuth.getState().error).toBeNull();
  expect(mocks.values.get("token")).toBe("new-token");
});
