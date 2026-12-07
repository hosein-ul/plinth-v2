import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "./schema";

export type Database = PgDatabase<PgQueryResultHKT, typeof schema>;
/** A database handle or an open transaction: both expose the same query-builder surface. */
export type Executor = Pick<Database, "select" | "insert" | "update" | "delete" | "execute" | "transaction">;

export interface DbHandle {
  db: Database;
  kind: "postgres" | "pglite";
  migrate(): Promise<void>;
  close(): Promise<void>;
}

export interface ConnectOptions {
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  statementTimeoutMs?: number;
}

const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/**
 * DATABASE_URL forms:
 *   postgres://user:pass@host:5432/db   production / docker compose (separate api + worker processes)
 *   pglite://memory                     tests
 *   pglite://./.data/dev                embedded Postgres (WASM) for single-process local dev
 * PGlite is real Postgres semantics but single-connection, single-process.
 */
export function connect(url: string, opts: ConnectOptions = {}): DbHandle {
  if (url.startsWith("pglite://")) {
    const target = url.slice("pglite://".length);
    const client = new PGlite(target === "memory" || target === "" ? undefined : target);
    const db = drizzlePglite(client, { schema }) as unknown as Database;
    return {
      db,
      kind: "pglite",
      migrate: () => migratePglite(db as never, { migrationsFolder }),
      close: () => client.close(),
    };
  }
  const pool = new pg.Pool({
    connectionString: url,
    // Serverless Postgres (e.g. Neon) benefits from a compact pool with short idle release
    // so idle sockets don't block compute auto-suspend or hit connection limits during deploys.
    max: opts.max ?? envPositiveInt("DB_POOL_MAX", 5),
    idleTimeoutMillis: opts.idleTimeoutMillis ?? envPositiveInt("DB_IDLE_TIMEOUT_MS", 10_000),
    connectionTimeoutMillis: opts.connectionTimeoutMillis ?? envPositiveInt("DB_CONNECTION_TIMEOUT_MS", 10_000),
    statement_timeout: opts.statementTimeoutMs ?? envPositiveInt("DB_STATEMENT_TIMEOUT_MS", 15_000),
    allowExitOnIdle: true,
  });
  // An idle client dropped by the server or a proxy emits 'error'; unhandled, it would kill the process.
  pool.on("error", (err) => console.error("[db] idle client error:", err.message));
  const db = drizzlePg(pool, { schema }) as unknown as Database;
  return {
    db,
    kind: "postgres",
    migrate: () => migratePg(db as never, { migrationsFolder }),
    close: () => pool.end(),
  };
}

export { schema };
