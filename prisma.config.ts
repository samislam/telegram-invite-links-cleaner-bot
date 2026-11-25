import { defineConfig } from 'prisma/config'

// Run the CLI through the package scripts (`bun run db:*`) so Bun loads .env.local /
// .env.development; the fallback keeps `prisma generate` working without any env.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.DATABASE_URL ?? 'file:./data/bot.db' },
})
