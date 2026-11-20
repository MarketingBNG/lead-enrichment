/**
 * Applies prisma/migrations with Prisma Migrate (`prisma migrate deploy`). Idempotent; safe to run on every start.
 * A database set up by the old SQL runner (table schema_migrations, no _prisma_migrations) already has the baseline schema:
 * the baseline is marked applied first, so nothing is recreated.
 */
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createDb } from "./pool.js";

const run = promisify(execFile);
const SERVICE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const BASELINE = "0_baseline";

async function prisma(url: string, args: string[]): Promise<string> {
  const cli = createRequire(import.meta.url).resolve("prisma/build/index.js");
  const { stdout } = await run(process.execPath, [cli, ...args], { cwd: SERVICE_DIR, env: { ...process.env, DATABASE_URL: url } });
  return stdout;
}

export async function migrate(url: string): Promise<string[]> {
  const db = createDb(url);
  try {
    const [t] = await db.$queryRawUnsafe<Array<{ legacy: boolean; prisma: boolean }>>(
      "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS legacy, to_regclass('public._prisma_migrations') IS NOT NULL AS prisma");
    let baselined = false;
    if (t!.prisma) {
      baselined = (await db.$queryRawUnsafe<unknown[]>("SELECT 1 FROM _prisma_migrations WHERE migration_name=$1", BASELINE)).length > 0;
    }
    if (t!.legacy && !baselined) await prisma(url, ["migrate", "resolve", "--applied", BASELINE]);
  } finally {
    await db.$disconnect();
  }
  const out = await prisma(url, ["migrate", "deploy"]);
  // "The following migration(s) have been applied: ... └─ 1_x/ └─ migration.sql"
  return [...out.matchAll(/└─ ([^/\s]+)\//g)].map((m) => m[1]!);
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("DATABASE_URL is not set"); process.exit(1); }
  const applied = await migrate(url);
  console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
