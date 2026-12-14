import { QRCodeSVG } from "qrcode.react";
import { type FormEvent, useState } from "react";
import { ApiError, api, setPermisos, setToken } from "../lib/api.js";
import { BackupCodes } from "./BackupCodes.js";

import { tenantDeUbicacion } from "../lib/tenant-host.js";

const SLUG_KEY = "gaespos_pos_slug";

interface SesionTenant {
  accessToken: string;
  user: { id: string; nombre: string; permissions: string[]; isOwner: boolean };
  /** El servidor dice a qué negocio entró, porque ya no se pide en la pantalla. */
  tenant?: { slug: string };
  backupCodes?: string[];
}
export interface LoginIdentity {
  id: string;
  nombre: string;
  permissions: string[];
  tenantSlug: string;
}
interface RetoMfa {
  mfaRequired?: boolean;
  mfaSetupRequired?: boolean;
  mfaToken?: string;
}

import { StorageGate, esErrorAlmacenamiento, useStorageRecovery } from "./StorageGate.js";

type Paso = "password" | "setup" | "verify" | "codes";

export function Login(props: { onLogin: (identity: LoginIdentity) => void }) {
  return (
    <StorageGate>
      <LoginForm {...props} />
    </StorageGate>
  );
}
function LoginForm({ onLogin }: { onLogin: (identity: LoginIdentity) => void }) {
  const slugFijo = tenantDeUbicacion(window.location.hostname, window.location.search);
  const [paso, setPaso] = useState<Paso>("password");
  // Ya no se pide en la pantalla: el servidor resuelve el negocio por el correo.
  const tenantSlug = slugFijo ?? localStorage.getItem(SLUG_KEY) ?? "";
  const [negocios, setNegocios] = useState<Array<{ slug: string; nombre: string }>>([]);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [usarRespaldo, setUsarRespaldo] = useState(false);
  const [mfaToken, setMfaToken] = useState("");
  const [otpauthUrl, setOtpauthUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [pendiente, setPendiente] = useState<SesionTenant | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const storageUnavailable = useStorageRecovery();
  function fail(err: unknown, fallback: string) {
    if (esErrorAlmacenamiento(err)) {
      storageUnavailable();
      return;
    }
    try {
      setToken(null);
    } catch {
      storageUnavailable();
      return;
    }
    setError(
      err instanceof ApiError && err.status === 401
        ? fallback
        : err instanceof Error
          ? err.message
          : fallback,
    );
  }

  async function entrar(ses: SesionTenant) {
    setToken(ses.accessToken);
    setPermisos(ses.user.permissions);
    localStorage.setItem(SLUG_KEY, ses.tenant?.slug ?? tenantSlug);
    onLogin({
      id: ses.user.id,
      nombre: ses.user.nombre,
      permissions: ses.user.permissions,
      tenantSlug: ses.tenant?.slug ?? tenantSlug,
    });
  }

  async function submitPassword(e?: FormEvent, slugElegido?: string) {
    e?.preventDefault();
    setError(null);
    setNegocios([]);
    setLoading(true);
    const slug = slugElegido ?? slugFijo ?? undefined;
    try {
      const res = await api<SesionTenant & RetoMfa>("/auth/tenant/login", {
        auth: false,
        body: { email, password, ...(slug ? { tenantSlug: slug } : {}) },
      });
      if (res.accessToken) {
        await entrar(res);
      } else if (res.mfaToken) {
        setMfaToken(res.mfaToken);
        if (res.mfaSetupRequired) {
          const s = await api<{ secret: string; otpauthUrl: string }>("/auth/tenant/mfa/setup", {
            token: res.mfaToken,
            method: "POST",
          });
          setOtpauthUrl(s.otpauthUrl);
          setSecret(s.secret);
          setPaso("setup");
        } else {
          setPaso("verify");
        }
      }
    } catch (err) {
      // 300: el correo existe en varios negocios y hay que elegir uno.
      if (err instanceof ApiError && err.status === 300) {
        const lista = (err.data as { negocios?: Array<{ slug: string; nombre: string }> } | null)
          ?.negocios;
        setNegocios(lista ?? []);
        setError(null);
      } else {
        fail(err, "Credenciales inválidas");
      }
    } finally {
      setLoading(false);
    }
  }

  async function submitCode(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      if (paso === "setup") {
        const ses = await api<SesionTenant>("/auth/tenant/mfa/activate", {
          token: mfaToken,
          body: { code },
        });
        if (ses.backupCodes?.length) {
          setBackupCodes(ses.backupCodes);
          setPendiente(ses);
          setPaso("codes");
        } else {
          await entrar(ses);
        }
      } else {
        const ses = await api<SesionTenant>("/auth/tenant/mfa/verify", {
          token: mfaToken,
          body: { code },
        });
        await entrar(ses);
      }
    } catch (err) {
      fail(err, "Código incorrecto");
    } finally {
      setLoading(false);
    }
  }

  const inputCls = "gx-input min-h-10";
  const codeCls = `${inputCls} text-center font-mono text-lg tracking-widest`;
  const btnCls = "gx-btn-primary min-h-10 w-full";

  return (
    <div className="flex h-full items-center justify-center p-4">
      <div className="w-full max-w-sm rounded-2xl bg-white p-8 shadow-lg">
        <h1 className="mb-1 font-bold text-2xl text-brand">GaesSoft POS</h1>
        <p className="mb-6 text-slate-500 text-sm">Inicia sesión para vender</p>

        {paso === "password" && (
          <form onSubmit={submitPassword}>
            {slugFijo && (
              <p className="mb-4 rounded-lg bg-brand/5 px-3 py-2 text-slate-600 text-sm">
                Negocio: <span className="font-semibold text-brand">{slugFijo}</span>
              </p>
            )}
            {negocios.length > 0 && (
              <div className="mb-4">
                <p className="mb-2 font-medium text-slate-700 text-sm">
                  Tu correo está en más de un negocio. ¿Con cuál entras?
                </p>
                <div className="flex flex-col gap-2">
                  {negocios.map((n) => (
                    <button
                      key={n.slug}
                      type="button"
                      onClick={() => void submitPassword(undefined, n.slug)}
                      className="gx-btn min-h-10 w-full justify-start border border-slate-300 font-normal hover:border-brand"
                    >
                      {n.nombre}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <label className="mb-3 block">
              <span className="gx-label">Correo</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={inputCls}
                required
              />
            </label>
            <label className="mb-5 block">
              <span className="gx-label">Contraseña</span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className={inputCls}
                required
              />
            </label>
            {error && <p className="mb-4 text-danger text-sm">{error}</p>}
            <button type="submit" disabled={loading} className={btnCls}>
              {loading ? "Entrando…" : "Entrar"}
            </button>
          </form>
        )}

        {paso === "setup" && (
          <form onSubmit={submitCode}>
            <p className="mb-3 text-slate-600 text-sm">
              Tu negocio exige verificación en dos pasos. Escanea con Google Authenticator y escribe
              el código de 6 dígitos.
            </p>
            <div className="mb-3 flex justify-center">
              <QRCodeSVG value={otpauthUrl} size={168} />
            </div>
            <p className="mb-3 break-all text-center text-slate-400 text-xs">
              Clave manual: <span className="font-mono">{secret}</span>
            </p>
            <input
              inputMode="numeric"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="123456"
              className={`mb-3 ${codeCls}`}
              required
            />
            {error && <p className="mb-3 text-danger text-sm">{error}</p>}
            <button type="submit" disabled={loading} className={btnCls}>
              {loading ? "Activando…" : "Activar y entrar"}
            </button>
          </form>
        )}

        {paso === "verify" && (
          <form onSubmit={submitCode}>
            <p className="mb-4 text-slate-600 text-sm">
              {usarRespaldo
                ? "Escribe uno de tus códigos de respaldo (xxxx-xxxx)."
                : "Escribe el código de 6 dígitos de tu app autenticadora."}
            </p>
            <input
              inputMode={usarRespaldo ? "text" : "numeric"}
              autoComplete="one-time-code"
              value={code}
              onChange={(e) =>
                setCode(
                  usarRespaldo
                    ? e.target.value
                        .toLowerCase()
                        .replace(/[^a-z0-9-]/g, "")
                        .slice(0, 14)
                    : e.target.value.replace(/\D/g, "").slice(0, 6),
                )
              }
              placeholder={usarRespaldo ? "xxxx-xxxx" : "123456"}
              className={`mb-3 ${codeCls}`}
              required
            />
            {error && <p className="mb-3 text-danger text-sm">{error}</p>}
            <button type="submit" disabled={loading} className={btnCls}>
              {loading ? "Entrando…" : "Entrar"}
            </button>
            <button
              type="button"
              onClick={() => {
                setUsarRespaldo((v) => !v);
                setCode("");
                setError(null);
              }}
              className="gx-btn-ghost mt-3 min-h-10 w-full text-brand hover:underline"
            >
              {usarRespaldo
                ? "Usar código de la app"
                : "Perdí mi teléfono · usar código de respaldo"}
            </button>
          </form>
        )}

        {paso === "codes" && pendiente && (
          <div>
            <BackupCodes codes={backupCodes} />
            <button type="button" onClick={() => entrar(pendiente)} className={`mt-4 ${btnCls}`}>
              Ya los guardé, entrar
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
