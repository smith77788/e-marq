/**
 * Starts a clean Supabase with every migration of this repository applied.
 *   npm run e2e:stack        start, or rebuild from zero
 *   npm run e2e:stack down   stop and delete
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JWT_SECRET } from "./config.ts";

const here = dirname(fileURLToPath(import.meta.url));
const migrations = join(here, "../../supabase/migrations");
const env = { ...process.env, E2E_JWT_SECRET: JWT_SECRET };

/** Files that cannot run on an empty database. A new name here needs a reason. */
const KNOWN_FAILURES: Record<string, string> = {
  "20260421210938_0049fb0c-176e-4bf1-b1af-1e3e6d9cde07.sql": "seeds one real store",
  "20260421211130_1a52d1ec-bf71-41d6-84c4-7c8dca247787.sql": "seeds one real store",
  "20260421212028_0d25eccc-713b-456e-bcd6-2a00fd0c77a4.sql": "seeds one real store",
  "20260423002725_065388c7-f9be-41a3-84f7-7e9d0f7772e7.sql": "seeds one real store",
  "20260423003429_57d0fa02-be20-41e4-82b9-19d6eee8f019.sql": "edits cron jobs made by hand",
  "20260429024112_0cf18c5a-c750-4334-a27a-96a1d1d648cd.sql": "edits cron jobs made by hand",
  "20260429032557_b9e8b2e0-0a3b-4186-a828-a87066f78a5c.sql": "edits cron jobs made by hand",
  "20260610000004_add_missing_fk_indexes.sql": "indexes a column that does not exist",
  "20260616000002_security_hardening.sql": "changes a return type without DROP",
  "20260616000003_payment_intent_idempotency.sql": "changes a return type without DROP",
};

const compose = (...args: string[]) =>
  execFileSync("docker", ["compose", "-f", join(here, "docker-compose.yml"), ...args], {
    env,
    stdio: ["ignore", "inherit", "inherit"],
  });

function psql(user: string, sql: string): string | null {
  const run = spawnSync(
    "docker",
    // prettier-ignore
    ["exec", "-i", "-e", "PGPASSWORD=postgres", "marq-e2e-db-1", "psql", "-h", "127.0.0.1", "-U", user, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-q1"],
    { input: sql, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (run.status === 0) return null;
  return run.stderr.split("\n").find((l) => l.includes("ERROR")) ?? run.stderr;
}
function mustRun(user: string, sql: string) {
  const error = psql(user, sql);
  if (error) throw new Error(error);
}

compose("down", "-v", "--remove-orphans");
if (process.argv[2] !== "down") {
  compose("up", "-d", "--wait", "db");
  mustRun(
    "supabase_admin",
    ["authenticator", "supabase_auth_admin", "supabase_storage_admin"]
      .map((role) => `ALTER ROLE ${role} PASSWORD 'postgres';`)
      .join("\n"),
  );
  compose("up", "-d", "auth");
  // Auth creates auth.users, and the migrations refer to it.
  const deadline = Date.now() + 60_000;
  while (psql("postgres", "SELECT is_anonymous FROM auth.users LIMIT 1")) {
    if (Date.now() > deadline) throw new Error("auth did not start");
    await new Promise((r) => setTimeout(r, 500));
  }

  mustRun("supabase_admin", readFileSync(join(here, "platform.sql"), "utf8"));
  // One migration makes the founder's account super admin and stops without it.
  const founder = /lower\('([^']+@[^']+)'\)/.exec(
    readFileSync(join(migrations, "20260421055125_1652ff27-40da-4853-aaa8-0508347b9fe2.sql"), "utf8"),
  )?.[1];
  mustRun(
    "supabase_auth_admin",
    `INSERT INTO auth.users (id, email) VALUES (gen_random_uuid(), '${founder}')`,
  );

  const unexpected: string[] = [];
  for (const file of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
    const error = psql("postgres", readFileSync(join(migrations, file), "utf8"));
    if (error && !(file in KNOWN_FAILURES)) unexpected.push(`${file}: ${error}`);
    if (!error && file in KNOWN_FAILURES) console.log(`now works, remove from the list: ${file}`);
  }
  if (unexpected.length) {
    console.error(`Migrations failed:\n${unexpected.join("\n")}`);
    process.exit(1);
  }
  compose("up", "-d", "rest");
  console.log("Test stack is ready.");
}
