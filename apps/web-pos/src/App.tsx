import { useEffect, useState } from "react";
import { DesktopCatalogStatus } from "./components/DesktopCatalogStatus.js";
import { Login, type LoginIdentity } from "./components/Login.js";
import { OfflineCatalog } from "./components/OfflineCatalog.js";
import { PosScreen } from "./components/PosScreen.js";
import { RegisterSetup } from "./components/RegisterSetup.js";
import { StorageGate } from "./components/StorageGate.js";
import { loadToken, setToken } from "./lib/api.js";
import { type LocalCatalogAccess, clearCatalogResume } from "./lib/local-catalog.js";
import type { CashierIdentity } from "./lib/session.js";
import type { Caja, Sucursal } from "./lib/types.js";

export interface Session {
  identity?: CashierIdentity;
  cajeroNombre: string;
  sucursal: Sucursal;
  caja: Caja | null;
}
export function App() {
  return (
    <StorageGate>
      <SessionApp />
    </StorageGate>
  );
}

function SessionApp() {
  const [offline, setOffline] = useState<LocalCatalogAccess | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [authenticated, setAuthenticated] = useState(() => !!loadToken());
  const [sessionExpired, setSessionExpired] = useState(false);
  const [ticketDiscardNotice, setTicketDiscardNotice] = useState(false);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === "gaespos_pos_token" || event.key === null) window.location.reload();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, []);
  useEffect(() => {
    const expired = () => {
      if (session) setSessionExpired(true);
      else setAuthenticated(false);
    };
    window.addEventListener("gaes-session-expired", expired);
    return () => window.removeEventListener("gaes-session-expired", expired);
  }, [session]);
  function handleLogin(identity: LoginIdentity) {
    setAuthenticated(true);
    setTicketDiscardNotice(false);
    if (
      session?.identity &&
      session.identity.id === identity.id &&
      session.identity.tenantSlug === identity.tenantSlug
    ) {
      setSession({
        ...session,
        cajeroNombre: identity.nombre,
        identity: identity as CashierIdentity,
      });
    } else if (session) {
      // Un cajero distinto no hereda el borrador del cajero cuya sesión venció.
      setSession(null);
      setTicketDiscardNotice(true);
    }
    setSessionExpired(false);
  }
  function handleLogout() {
    clearCatalogResume();
    setOffline(null);
    setToken(null);
    setSession(null);
    setAuthenticated(false);
  }
  if (!authenticated) return <Login onLogin={handleLogin} />;
  if (offline)
    return (
      <OfflineCatalog
        access={offline}
        onReconnect={() => setOffline(null)}
        onLogout={handleLogout}
      />
    );
  if (!session)
    return (
      <>
        {ticketDiscardNotice && (
          <p role="status" className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-center text-amber-900 text-sm">
            Iniciaste con otro usuario; el ticket anterior se descartó por seguridad.
          </p>
        )}
        <RegisterSetup onReady={setSession} onOffline={setOffline} onLogout={handleLogout} />
      </>
    );
  return (
    <div className="flex h-full flex-col">
      {ticketDiscardNotice && (
        <p role="status" className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-center text-amber-900 text-sm">
          Iniciaste con otro usuario; el ticket anterior se descartó por seguridad.
        </p>
      )}
      <DesktopCatalogStatus session={session} />
      <div className="min-h-0 flex-1">
        <PosScreen session={session} onLogout={handleLogout} />
      </div>
      {sessionExpired && (
        <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-950/70 p-4" role="dialog" aria-modal="true" aria-labelledby="session-expired-title">
          <div className="w-full max-w-lg rounded-2xl bg-white p-4 shadow-2xl">
            <h2 id="session-expired-title" className="mb-2 text-center font-semibold text-slate-900">
              La sesión venció
            </h2>
            <p className="mb-3 text-center text-slate-600 text-sm">
              El ticket se conserva mientras vuelves a entrar con la misma cuenta. Si usas otra cuenta,
              el borrador se descartará por seguridad.
            </p>
            <div className="h-[min(32rem,70vh)]">
              <Login onLogin={handleLogin} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
