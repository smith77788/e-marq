/** Addresses and keys of the local test stack. Nothing here is a real secret. */
import { createHmac } from "node:crypto";

export const JWT_SECRET = "marq-e2e-only-secret-with-at-least-32-characters";
export const SUPABASE_URL = "http://127.0.0.1:54321";
export const APP_URL = "http://127.0.0.1:4173";

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function apiKey(role: "anon" | "service_role"): string {
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ iss: "marq-e2e", role, iat: 1_700_000_000, exp: 4_000_000_000 })}`;
  return `${body}.${createHmac("sha256", JWT_SECRET).update(body).digest("base64url")}`;
}

export const ANON_KEY = apiKey("anon");
export const SERVICE_KEY = apiKey("service_role");

/** Environment of the app under test. No AI, mail or messenger keys on purpose. */
export const APP_ENV: Record<string, string> = {
  SUPABASE_URL,
  VITE_SUPABASE_URL: SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY: ANON_KEY,
  VITE_SUPABASE_PUBLISHABLE_KEY: ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
  CRON_SECRET: "marq-e2e-cron-secret-with-32-characters",
  APP_BASE_URL: APP_URL,
  PUBLIC_APP_URL: APP_URL,
  VITE_PUBLIC_APP_URL: APP_URL,
};
