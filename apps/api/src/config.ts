import { z } from "zod";
import { loadSecretKeyring } from "./lib/field-encryption.js";
import { VERTICALES, type Vertical } from "./lib/verticales.js";

const webAdminUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    );
  }, "WEB_ADMIN_URL debe usar HTTPS o HTTP solo en localhost");

const configSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  // "::" (IPv6, dual-stack) para que el api sea alcanzable por la red privada de
  // Railway (`*.railway.internal` es IPv6-only). En 0.0.0.0 el proxy /api de las
  // SPAs se cuelga. `::` también acepta IPv4 en Linux dual-stack.
  HOST: z.string().default("::"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  DATABASE_URL_MASTER: z.string().url(),
  DATABASE_URL_TENANT: z.string().url().optional(),
  REDIS_URL: z.string().url().optional(),
  JWT_SECRET: z.string().min(32, "JWT_SECRET debe tener al menos 32 caracteres"),
  JWT_REFRESH_SECRET: z.string().min(32, "JWT_REFRESH_SECRET debe tener al menos 32 caracteres"),
  COOKIE_SECRET: z.string().min(32, "COOKIE_SECRET debe tener al menos 32 caracteres"),
  APP_DATA_ENCRYPTION_KEYS: z.string().optional(),
  APP_DATA_ENCRYPTION_ACTIVE_KEY_ID: z.string().optional(),
  APP_DATA_ENCRYPTION_LEGACY_MODE: z.enum(["allow", "strict"]).default("allow"),
  ACCESS_TOKEN_TTL_MIN: z.coerce.number().int().positive().default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  STOREFRONT_READ_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(1000),
  RATE_LIMIT_WINDOW: z.string().default("1 minute"),
  // Legacy hop-count setting. Fastify >=5.12.1 intentionally ignores forwarded
  // IPs with numeric trustProxy: a hop count cannot authenticate the peer.
  // Keep fail-closed socket identity; never replace this with trustProxy:true.
  // Proxy client identity needs an explicit verified ingress contract before
  // changing this policy (including private-network access to the listener).
  TRUST_PROXY_HOPS: z.coerce.number().int().nonnegative().default(1),
  // Explicit peer addresses/CIDRs only. Empty means socket identity; never
  // infer trusted networks from a hosting provider or a forwarded header.
  TRUST_PROXY_PEERS: z.string().default(""),
  BILLING_SCHEDULER_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  BILLING_RUN_INTERVAL_MIN: z.coerce.number().int().min(1).max(1440).default(15),
  FLOWS_SCHEDULER_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  FLOWS_RUN_INTERVAL_MIN: z.coerce.number().int().positive().default(360),
  RECORDATORIOS_SCHEDULER_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  RECORDATORIOS_RUN_INTERVAL_MIN: z.coerce.number().int().positive().default(60),
  INCIDENT_AUDITOR_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  INCIDENT_AUDITOR_INTERVAL_MIN: z.coerce.number().int().positive().default(5),
  INCIDENT_ALERT_EMAIL: z.string().email().optional(),
  INCIDENT_ALERT_COOLDOWN_MIN: z.coerce.number().int().positive().default(30),
  // Base pública del API para armar el link de confirmación de citas que se
  // manda al tutor (anti-no-show). En prod = dominio del API.
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:3000"),
  // Origen del panel web donde el dueño confirma el correo de su registro.
  WEB_ADMIN_URL: webAdminUrlSchema.default("https://app.angaes.com"),
  // Giros que atiende esta instalación, separados por coma (p. ej. "retail_mayoreo").
  // Vacío = todos. Lo que no está activo ni se carga en el API ni se ofrece al
  // dar de alta un negocio: así el piloto de Retail no expone módulos de salud.
  VERTICALES_ACTIVAS: z
    .string()
    .optional()
    .transform((valor, ctx): Vertical[] | undefined => {
      const lista = (valor ?? "")
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
      if (lista.length === 0) return undefined;
      const desconocidas = lista.filter((v) => !(VERTICALES as readonly string[]).includes(v));
      if (desconocidas.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Verticales desconocidas: ${desconocidas.join(", ")}. Usa: ${VERTICALES.join(", ")}`,
        });
        return z.NEVER;
      }
      return lista as Vertical[];
    }),
  // Billing de la plataforma (cobro de suscripción al tenant). Ambas son opcionales
  // (dev/tests usan el cobro mock), pero si hay STRIPE_API_KEY el webhook queda vivo
  // y el secreto de firma es OBLIGATORIO: sin él la verificación fallaría-abierto.
  STRIPE_API_KEY: z.string().trim().min(1).optional(),
  STRIPE_WEBHOOK_SECRET: z
    .string()
    .trim()
    .min(16, "STRIPE_WEBHOOK_SECRET debe tener al menos 16 caracteres")
    .optional(),
});

const configSchemaChecked = configSchema.superRefine((cfg, ctx) => {
  const hasKeyring = Boolean(cfg.APP_DATA_ENCRYPTION_KEYS && cfg.APP_DATA_ENCRYPTION_ACTIVE_KEY_ID);
  if (cfg.NODE_ENV === "production" && !hasKeyring) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["APP_DATA_ENCRYPTION_KEYS"],
      message: "El keyring de cifrado de datos es obligatorio en producción",
    });
  }
  if (cfg.NODE_ENV === "production" && cfg.APP_DATA_ENCRYPTION_LEGACY_MODE !== "strict") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["APP_DATA_ENCRYPTION_LEGACY_MODE"],
      message: "Después de migrar los secretos legacy, producción debe usar modo strict",
    });
  }
  if (hasKeyring) {
    try {
      loadSecretKeyring({
        APP_DATA_ENCRYPTION_KEYS: cfg.APP_DATA_ENCRYPTION_KEYS,
        APP_DATA_ENCRYPTION_ACTIVE_KEY_ID: cfg.APP_DATA_ENCRYPTION_ACTIVE_KEY_ID,
      });
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["APP_DATA_ENCRYPTION_KEYS"],
        message: error instanceof Error ? error.message : "Keyring de cifrado inválido",
      });
    }
  } else if (cfg.APP_DATA_ENCRYPTION_KEYS || cfg.APP_DATA_ENCRYPTION_ACTIVE_KEY_ID) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["APP_DATA_ENCRYPTION_KEYS"],
      message: "Configura juntos APP_DATA_ENCRYPTION_KEYS y APP_DATA_ENCRYPTION_ACTIVE_KEY_ID",
    });
  }
  if (cfg.STRIPE_API_KEY && !cfg.STRIPE_WEBHOOK_SECRET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["STRIPE_WEBHOOK_SECRET"],
      message: "STRIPE_WEBHOOK_SECRET es obligatorio cuando STRIPE_API_KEY está configurada",
    });
  }
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(): Config {
  const parsed = configSchemaChecked.safeParse(process.env);
  if (!parsed.success) {
    console.error("[config] Variables de entorno inválidas:");
    console.error(parsed.error.flatten().fieldErrors);
    process.exit(1);
  }
  return parsed.data;
}
