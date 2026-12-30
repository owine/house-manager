import { createDbClient, type DbClient } from './db-client';

export type { TransactionClient } from './db-client';

const globalForPrisma = globalThis as unknown as { prisma?: DbClient };

// Still called `prisma`: ZenStack keeps Prisma's query API, so the call sites did
// not change when the client underneath did.
export const prisma: DbClient = globalForPrisma.prisma ?? createDbClient(process.env.DATABASE_URL);

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
