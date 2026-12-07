// =========================================================================
// env.ts — Single source of truth for environment variables
//
// How it works:
//   1. dotenv loads .env then .env.local into process.env at import time
//   2. Zod parses & validates every required variable
//   3. If anything is missing or wrong, the server crashes IMMEDIATELY with a
//      clear error message — far better than a silent undefined at runtime
//   4. All other files import `env` from here instead of reading process.env
// =========================================================================

import { config as loadEnv } from "dotenv";
import { z } from "zod";

// Load env files locally if present (.env.local overrides .env).
// Wrapped in try/catch because Cloudflare Workers has no local .env filesystem.
let envFilesLoaded = false;
function loadLocalEnvFiles() {
  if (envFilesLoaded) return;
  envFilesLoaded = true;
  try {
    loadEnv({ path: ".env" });
    loadEnv({ path: ".env.local" });
  } catch {
    // Ignore when running in edge/serverless runtimes without filesystem access
  }
}

const EnvSchema = z.object({
  // Server
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  PORT: z.coerce.number().int().positive().default(8080),

  // MongoDB
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
  MONGODB_DB_NAME: z.string().default("orderflow"),
  MONGODB_BOOKINGS_DB_NAME: z.string().default("bookings"),

  // JWT
  JWT_SECRET: z.string().min(16, "JWT_SECRET must be at least 16 characters"),
  REFRESH_JWT_SECRET: z
    .string()
    .min(16, "REFRESH_JWT_SECRET must be at least 16 characters")
    .optional(),

  // Cloudinary
  CLOUDINARY_CLOUD_NAME: z.string().min(1, "CLOUDINARY_CLOUD_NAME is required"),
  CLOUDINARY_API_KEY: z.string().min(1, "CLOUDINARY_API_KEY is required"),
  CLOUDINARY_API_SECRET: z.string().min(1, "CLOUDINARY_API_SECRET is required"),

  // CORS
  ALLOWED_ORIGINS: z.string().default("http://localhost:4321"),

  // Timezone
  TIMEZONE: z.string().default("Asia/Kolkata"),

  // SMTP Email
  MAIL_USER: z.string().optional().default(""),
  MAIL_CODE: z.string().optional().default(""),
  SMTP_HOST: z.string().default("smtp.gmail.com"),
  SMTP_PORT: z.coerce.number().default(465),
  SHOP_EMAIL: z.string().optional().default("cherrybrush.in@gmail.com"),

  // Logging
  LOG_LEVEL: z
    .enum(["trace", "debug", "info", "warn", "error", "fatal"])
    .default("info"),
});

export type Env = z.infer<typeof EnvSchema>;

let cachedEnv: Env | null = null;

/** Lazily parse and validate process.env so Cloudflare Workers secrets/vars
 *  populated per-isolate/per-request are read without crashing at import time. */
export function getEnv(): Env {
  if (cachedEnv) return cachedEnv;
  loadLocalEnvFiles();

  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.flatten().fieldErrors;
    const summary = Object.entries(issues)
      .map(([key, messages]) => `${key}: ${messages?.join(", ")}`)
      .join("; ");
    console.error("❌ Invalid environment variables:", summary);
    throw new Error(`Invalid environment variables: ${summary}`);
  }

  cachedEnv = parsed.data;
  return cachedEnv;
}

export const env: Env = new Proxy({} as Env, {
  get(_target, prop: string | symbol) {
    return getEnv()[prop as keyof Env];
  },
});

export function getRefreshSecret(): string {
  const e = getEnv();
  return e.REFRESH_JWT_SECRET ?? e.JWT_SECRET;
}
