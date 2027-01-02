import ipaddr from "ipaddr.js";
import { z } from "zod";
export const ENV = Symbol("ENV");
const schema = z.object({
  MAIL_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.string().email().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMTP_PASSWORD_FILE: z.literal("/run/mujez-mail-smtp/password").optional(),
  WELCOME_ENCRYPTION_KEY: z
    .string()
    .regex(/^[A-Za-z0-9+/]{43}=$/)
    .optional(),
  DASHBOARD_URL: z.string().url().optional(),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  EGYPT_HOLIDAYS_BASE_URL: z
    .string()
    .url()
    .default("https://date.nager.at/api/v3"),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().url(),
  PLATFORM_DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  TRUST_PROXY_CIDRS: z.string().default(""),
  CORS_ORIGINS: z.string().default("http://localhost:4200"),
  GEMINI_API_KEY: z.string().min(10).optional(),
  GEMINI_TRANSCRIBE_MODEL: z
    .string()
    .min(1)
    .max(100)
    .default("gemini-3.5-transcribe"),
  R2_ENDPOINT: z.string().url().optional(),
  R2_BUCKET: z.string().min(1).optional(),
  R2_PUBLIC_BASE_URL: z.string().url().optional(),
  R2_ACCESS_KEY_ID: z.string().min(1).optional(),
  R2_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  META_APP_SECRET: z.string().min(1).optional(),
  META_WEBHOOK_VERIFY_TOKEN: z.string().min(16).optional(),
  META_API_VERSION: z.string().regex(/^v\d+\.\d+$/).default("v27.0"),
  /** Firebase service-account JSON for push notifications; push is off without it. */
  FIREBASE_SERVICE_ACCOUNT_FILE: z.string().min(1).optional(),
  /** Error tracking is off without it (local dev, tests). */
  SENTRY_DSN: z.string().url().optional(),
  /** Tags reported errors so staging and production don't mix in Sentry. */
  SENTRY_ENVIRONMENT: z.string().min(1).default("development"),
});
export type Environment = z.infer<typeof schema>;
export function parseEnvironment(input: NodeJS.ProcessEnv): Environment {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new Error(
      "Invalid configuration: " +
        result.error.issues.map((i) => i.path.join(".")).join(","),
    );
  const env = result.data;
  if (
    env.NODE_ENV !== "test" &&
    env.EGYPT_HOLIDAYS_BASE_URL !== "https://date.nager.at/api/v3"
  )
    throw new Error("Invalid EGYPT_HOLIDAYS_BASE_URL");
  if (
    env.DASHBOARD_URL &&
    (new URL(env.DASHBOARD_URL).origin + "/" !== env.DASHBOARD_URL ||
      (env.NODE_ENV === "production" &&
        !env.DASHBOARD_URL.startsWith("https://")))
  )
    throw new Error("Invalid DASHBOARD_URL");
  for (const cidr of env.TRUST_PROXY_CIDRS.split(",").filter(Boolean)) {
    const range = ipaddr.parseCIDR(cidr);
    if (range[1] === 0)
      throw new Error("Unrestricted proxy trust is forbidden");
  }
  for (const key of ["DATABASE_URL", "PLATFORM_DATABASE_URL"] as const)
    if (!["postgres:", "postgresql:"].includes(new URL(env[key]).protocol))
      throw new Error(key + " must use PostgreSQL");
  if (!["redis:", "rediss:"].includes(new URL(env.REDIS_URL).protocol))
    throw new Error("REDIS_URL must use Redis");
  for (const origin of env.CORS_ORIGINS.split(",")) {
    if (
      new URL(origin).origin !== origin ||
      (env.NODE_ENV === "production" && !origin.startsWith("https://"))
    )
      throw new Error("Invalid CORS origin");
  }
  return env;
}
