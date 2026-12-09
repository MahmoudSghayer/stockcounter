import { randomUUID } from 'node:crypto';
import { hashPassword } from '../../src/auth/password.js';
import type { Prisma } from '../../src/db/types.js';
import type { TestApp } from './create-test-app.js';

/** Password used by every fixture user (a TEST value; the real app never sees it). */
export const TEST_PASSWORD = 'Test-Passw0rd!';

/** A fresh idempotency key. */
export function opId(label = 'op'): string {
  return `${label}-${randomUUID()}`;
}

let counter = 0;
function next(): number {
  counter += 1;
  return counter;
}

type UserRow = Prisma.UserGetPayload<object>;

export interface CreateUserOptions {
  username?: string;
  displayName?: string;
  password?: string;
  role?: string;
  isActive?: boolean;
}

/** Insert a user straight into the database (bypasses the API and its audit trail). */
export async function createUser(
  t: TestApp,
  options: CreateUserOptions = {},
): Promise<{ user: UserRow; password: string }> {
  const n = next();
  const password = options.password ?? TEST_PASSWORD;
  const user = await t.prisma.user.create({
    data: {
      username: options.username ?? `user${n}`,
      displayName: options.displayName ?? `User ${n}`,
      passwordHash: await hashPassword(password, t.ctx.config.bcryptCost),
      role: options.role ?? 'ADMIN',
      isActive: options.isActive ?? true,
    },
  });
  return { user, password };
}

/** Create a user and log in; returns the cookie-carrying supertest agent. */
export async function loginAs(
  t: TestApp,
  credentials: { username: string; password: string },
  headers: Record<string, string> = {},
): Promise<ReturnType<TestApp['agent']>> {
  const agent = t.agent();
  const res = await agent.post('/api/auth/login').set(headers).send(credentials);
  if (res.status !== 200) {
    throw new Error(`login failed for ${credentials.username}: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return agent;
}

/** Create a user (ADMIN by default) and log in as them. */
export async function createUserAndLogin(
  t: TestApp,
  options: CreateUserOptions = {},
): Promise<{ user: UserRow; password: string; agent: ReturnType<TestApp['agent']> }> {
  const { user, password } = await createUser(t, options);
  const agent = await loginAs(t, { username: user.username, password });
  return { user, password, agent };
}

/**
 * Insert an inventory session directly (ACTIVE by default). Only one session can be ACTIVE,
 * so creating an ACTIVE fixture first marks any previously ACTIVE session COMPLETED.
 */
export async function createCountSession(
  t: TestApp,
  createdById: string,
  options: { name?: string; status?: 'ACTIVE' | 'COMPLETED' | 'ARCHIVED'; copiedFromId?: string } = {},
) {
  const status = options.status ?? 'ACTIVE';
  if (status === 'ACTIVE') {
    await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED', endedAt: new Date() } });
  }
  return t.prisma.countSession.create({
    data: {
      name: options.name ?? `Session ${next()}`,
      status,
      createdById,
      endedAt: status === 'ACTIVE' ? null : new Date(),
      copiedFromId: options.copiedFromId ?? null,
    },
  });
}

export interface CreateProductOptions {
  countSessionId: string;
  userId: string;
  barcode?: string;
  name?: string;
  unitPriceAgorot?: number;
  quantity?: number;
  kind?: 'UNIT' | 'PACK';
  packSize?: number;
  /** Extra linked barcodes, e.g. `[{ barcode: '729...', unitsPerScan: 6, label: '6-pack' }]`. */
  packLinks?: Array<{ barcode: string; unitsPerScan: number; label?: string }>;
}

/** Insert a product with its own barcode (and optional pack links) directly into the database. */
export async function createProduct(t: TestApp, options: CreateProductOptions) {
  const n = next();
  const barcode = options.barcode ?? `729${String(n).padStart(10, '0')}`;
  return t.prisma.product.create({
    data: {
      countSessionId: options.countSessionId,
      primaryBarcode: barcode,
      name: options.name ?? `Product ${n}`,
      unitPriceAgorot: options.unitPriceAgorot ?? 1000,
      quantity: options.quantity ?? 0,
      kind: options.kind ?? 'UNIT',
      packSize: options.kind === 'PACK' ? (options.packSize ?? 6) : null,
      source: 'MANUAL',
      createdById: options.userId,
      updatedById: options.userId,
      barcodes: {
        create: [
          { countSessionId: options.countSessionId, barcode, unitsPerScan: 1 },
          ...(options.packLinks ?? []).map((link) => ({
            countSessionId: options.countSessionId,
            barcode: link.barcode,
            unitsPerScan: link.unitsPerScan,
            label: link.label ?? null,
          })),
        ],
      },
    },
    include: { barcodes: true },
  });
}

/** Everything most inventory tests need: an admin (logged in), an ACTIVE session and one product. */
export async function setupInventory(
  t: TestApp,
  productOptions: Partial<Omit<CreateProductOptions, 'countSessionId' | 'userId'>> = {},
) {
  const { user, agent, password } = await createUserAndLogin(t);
  const session = await createCountSession(t, user.id);
  const product = await createProduct(t, {
    countSessionId: session.id,
    userId: user.id,
    quantity: 10,
    ...productOptions,
  });
  return { user, password, agent, session, product };
}

/** POST /api/products/:id/quantity with a fresh clientOpId. */
export function postQuantity(
  agent: ReturnType<TestApp['agent']>,
  productId: string,
  body: Record<string, unknown>,
) {
  return agent.post(`/api/products/${productId}/quantity`).send({ clientOpId: opId(), method: 'MANUAL', ...body });
}
