import { defineConfig } from "prisma/config";

// DATABASE_URL comes from the environment (Coolify in production, .env locally).
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: { url: process.env.DATABASE_URL ?? "" },
});
