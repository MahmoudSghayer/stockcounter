import type { ActivityEventDto, AuditEventDto, CountSessionDto, MeResponse, ProductDto, Role, UserDto } from '@stockcounter/shared';

export function makeUser(role: Role = 'ADMIN', overrides: Partial<UserDto> = {}): UserDto {
  return {
    id: 'u1',
    username: 'dana',
    displayName: 'Dana Levi',
    role,
    isActive: true,
    locale: 'en',
    theme: 'light',
    createdAt: '2026-12-01T08:00:00.000Z',
    lastLoginAt: null,
    ...overrides,
  };
}

export function meResponse(user: UserDto = makeUser()): MeResponse {
  return { user, session: { expiresAt: '2026-12-14T10:00:00.000Z', idleExpiresAt: '2026-12-08T10:00:00.000Z' } };
}

export function makeProduct(overrides: Partial<ProductDto> = {}): ProductDto {
  return {
    id: 'p1',
    countSessionId: 's1',
    primaryBarcode: '7290000000035',
    name: 'Beer 330ml',
    unitPriceAgorot: 490,
    quantity: 12,
    valueAgorot: 12 * 490,
    kind: 'UNIT',
    packSize: null,
    unitLabel: 'יחידה',
    version: 3,
    source: 'MANUAL',
    createdAt: '2026-12-06T10:00:00.000Z',
    createdById: 'u1',
    updatedAt: '2026-12-06T11:00:00.000Z',
    updatedById: 'u1',
    barcodes: [{ id: 'b1', barcode: '7290000000035', unitsPerScan: 1, label: null }],
    ...overrides,
  };
}

export function makeSession(overrides: Partial<CountSessionDto> = {}): CountSessionDto {
  return {
    id: 's1',
    name: 'December count',
    status: 'ACTIVE',
    createdById: 'u1',
    createdByName: 'Dana Levi',
    createdAt: '2026-12-06T08:00:00.000Z',
    startedAt: '2026-12-06T08:00:00.000Z',
    endedAt: null,
    copiedFromId: null,
    totals: { productCount: 2, unitCount: 15, valueAgorot: 5230 },
    ...overrides,
  };
}

export function makeEvent(overrides: Partial<AuditEventDto> = {}): AuditEventDto {
  return {
    id: 'e1',
    operationId: 'op1',
    createdAt: '2026-12-07T08:15:00.000Z',
    userId: 'u1',
    username: 'dana',
    displayName: 'Dana Levi',
    countSessionId: 's1',
    productId: 'p1',
    productName: 'Beer 330ml',
    barcode: '7290000000035',
    action: 'QTY_ADD',
    method: 'MANUAL',
    prevValue: null,
    newValue: null,
    qtyBefore: 10,
    qtyDelta: 5,
    qtyAfter: 15,
    unitsPerScan: 1,
    priceBeforeAgorot: null,
    priceAfterAgorot: null,
    reason: null,
    authSessionId: 'a1',
    deviceId: 'device-123456',
    ip: '192.168.1.20',
    meta: null,
    ...overrides,
  };
}

/** What the socket broadcasts: the audit row without ip / device / auth session / meta. */
export function toActivity(event: AuditEventDto): ActivityEventDto {
  const { authSessionId: _a, deviceId: _d, ip: _i, meta: _m, ...activity } = event;
  return activity;
}

export function page<T>(items: T[], extra: { total?: number; page?: number; pageSize?: number } = {}) {
  return { items, total: extra.total ?? items.length, page: extra.page ?? 1, pageSize: extra.pageSize ?? 30 };
}
