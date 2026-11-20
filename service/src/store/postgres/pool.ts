/** Prisma client for Postgres (driver adapter over node-postgres). One client per process. */
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "../../generated/prisma/client.js";

export type Db = PrismaClient;

export function createDb(url: string): Db {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 10 }) });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;

/** Raw SQL for what Prisma's query API cannot express atomically (ON CONFLICT DO NOTHING RETURNING, compare-and-set, jsonb operators). */
export const raw = (db: Db) => ({
  rows: <T = Row>(sql: string, ...params: unknown[]) => db.$queryRawUnsafe<T[]>(sql, ...params),
  exec: (sql: string, ...params: unknown[]) => db.$executeRawUnsafe(sql, ...params),
});

/** Prisma JSON input: undefined leaves the column untouched, null stores SQL NULL, anything else is stored as JSON. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const j = (v: unknown): any => (v === undefined ? undefined : v === null ? Prisma.DbNull : (v as object));
