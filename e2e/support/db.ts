/** Direct look into the test database, past the app and past RLS. */
import { execFileSync } from "node:child_process";

export type SqlValue = string | number | boolean | null;

/** Runs one SELECT and returns its rows. Values go in as :'name' variables, never by hand. */
export function sql<Row>(query: string, vars: Record<string, SqlValue> = {}): Row[] {
  const out = execFileSync(
    "docker",
    // prettier-ignore
    ["exec", "-i", "-e", "PGPASSWORD=postgres", "marq-e2e-db-1", "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres",
      "-v", "ON_ERROR_STOP=1", "-qAt", ...Object.entries(vars).flatMap(([k, v]) => ["-v", `${k}=${v}`])],
    {
      input: `SELECT coalesce(json_agg(q), '[]') FROM (${query}) q;`,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  return JSON.parse(out) as Row[];
}

export function one<Row>(query: string, vars: Record<string, SqlValue> = {}): Row {
  const rows = sql<Row>(query, vars);
  if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}: ${query}`);
  return rows[0];
}
