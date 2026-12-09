import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

/** Interactive-transaction client (what `prisma.$transaction(async (tx) => ...)` gives you). */
export type Tx = Prisma.TransactionClient;

/** Either the root client or a transaction client. Query helpers accept this so they work in both. */
export type Db = PrismaClient | Tx;

export type { Prisma, PrismaClient };
