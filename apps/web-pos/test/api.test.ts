import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, loadToken, puede, setPermisos, setToken } from "../src/lib/api.js";

const reload = vi.fn();
const dispatchEvent = vi.fn();
beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { reload }, dispatchEvent });
  reload.mockReset();
  dispatchEvent.mockReset();
  setToken(null);
});
afterEach(() => vi.unstubAllGlobals());

describe("POS API failures", () => {
  it("does not expose internal errors or proxy HTML", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response("<html>secret backend path</html>", { status: 502 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ message: "database password detail" }), { status: 500 }),
        ),
    );
    for (let index = 0; index < 2; index++) {
      await expect(api("/t/ventas")).rejects.toThrow("servicio no está disponible");
    }
  });
  it("preserves the POS draft and asks for reauthentication on session expiry", async () => {
    setToken("a");
    setPermisos(["*"]);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("Unauthorized", { status: 401 })),
    );
    await expect(api("/t/sucursales")).rejects.toMatchObject({ status: 401 });
    expect(loadToken()).toBe("a");
    expect(puede("ventas.crear")).toBe(true);
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });
  it("does not close a new session because an old request returns 401", async () => {
    setToken("a");
    let deliver: (response: Response) => void = () => {
      throw new Error("Not started");
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            deliver = resolve;
          }),
      ),
    );
    const result = api("/t/sucursales");
    setToken("b");
    setPermisos(["ventas.crear"]);
    deliver(new Response("Unauthorized", { status: 401 }));
    await expect(result).rejects.toMatchObject({ status: 401 });
    expect(loadToken()).toBe("b");
    expect(puede("ventas.crear")).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  });
  it("treats malformed success as uncertain and never retries a write", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response("<html>proxy</html>", { status: 200 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(api("/t/ventas", { body: { total: "10" } })).rejects.toThrow(
      "Verifica el resultado",
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("observes external logout instead of reusing an in-memory session", async () => {
    setToken("a");
    localStorage.removeItem("gaespos_pos_token");
    const fetcher = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetcher);
    await api("/t/sucursales");
    expect(fetcher.mock.calls[0]?.[1].headers.Authorization).toBeUndefined();
  });
  it("does not clear the session for a rejected explicit MFA token", async () => {
    setToken("a");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("Unauthorized", { status: 401 })),
    );
    await expect(
      api("/auth/tenant/mfa/verify", { token: "a", body: { code: "invalid" } }),
    ).rejects.toMatchObject({ status: 401 });
    expect(loadToken()).toBe("a");
    expect(reload).not.toHaveBeenCalled();
  });
});
