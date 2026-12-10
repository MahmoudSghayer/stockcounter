import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTIONS,
  AUDIT_ACTION_CATEGORIES,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  addPackLinkSchema,
  agorotToIlsString,
  createProductSchema,
  defaultSettings,
  formatILS,
  lineValueAgorot,
  parseIlsToAgorot,
  passwordSchema,
  quantityOperationSchema,
  updateProductSchema,
} from '../src/index.js';

describe('AuditAction (frozen list)', () => {
  it('contains exactly the 40 actions (the 36 of ARCHITECTURE.md and its amendments + the four catalog actions)', () => {
    expect([...AUDIT_ACTIONS].sort()).toEqual(
      [
        'LOGIN', 'LOGIN_FAILED', 'LOGOUT', 'USER_CREATE', 'USER_UPDATE', 'USER_ACTIVATE',
        'USER_DEACTIVATE', 'PASSWORD_RESET', 'SESSION_CREATE', 'SESSION_COMPLETE',
        'SESSION_REOPEN', 'SESSION_ARCHIVE', 'BARCODE_SCAN', 'PRODUCT_CREATE',
        'PRODUCT_NAME_CHANGE', 'PRICE_CHANGE', 'PRODUCT_EDIT', 'PACK_LINK_ADD',
        'PACK_LINK_REMOVE', 'QTY_ADD', 'QTY_REMOVE', 'QTY_SET', 'QTY_CORRECTION',
        'AI_RECOGNITION', 'EXCEL_IMPORT', 'IMPORT_PRODUCT_CREATE', 'IMPORT_PRODUCT_UPDATE',
        'EXCEL_EXPORT', 'REPORT_EXPORT', 'BACKUP_CREATE', 'BACKUP_RESTORE', 'SETTINGS_CHANGE',
        'SESSION_DELETE', 'SESSION_RESTORE', 'SERVER_RESTART', 'DOUBLE_COUNT_REVIEWED',
        'CATALOG_ADD', 'CATALOG_EDIT', 'CATALOG_DELETE', 'CATALOG_IMPORT',
      ].sort(),
    );
    expect(AUDIT_ACTIONS).toHaveLength(40);
  });

  it('puts every action in exactly one category', () => {
    const all = Object.values(AUDIT_ACTION_CATEGORIES).flat();
    expect([...all].sort()).toEqual([...AUDIT_ACTIONS].sort());
  });
});

describe('money helpers', () => {
  it('converts agorot to a ₪ string without floats', () => {
    expect(agorotToIlsString(3590)).toBe('35.90');
    expect(agorotToIlsString(5)).toBe('0.05');
    expect(agorotToIlsString(0)).toBe('0.00');
    expect(agorotToIlsString(-150)).toBe('-1.50');
  });

  it('parses typed ₪ amounts strictly', () => {
    expect(parseIlsToAgorot('35.90')).toBe(3590);
    expect(parseIlsToAgorot('35.9')).toBe(3590);
    expect(parseIlsToAgorot('35,90')).toBe(3590);
    expect(parseIlsToAgorot('₪ 1,234.50')).toBe(123450);
    expect(parseIlsToAgorot('7')).toBe(700);
    expect(parseIlsToAgorot('0.07')).toBe(7);
    expect(parseIlsToAgorot('')).toBeNull();
    expect(parseIlsToAgorot('abc')).toBeNull();
    expect(parseIlsToAgorot('-3')).toBeNull();
    expect(parseIlsToAgorot('1.234')).toBeNull();
    expect(parseIlsToAgorot('999999999')).toBeNull();
  });

  it('computes line value in integers: 35.90 × 15 = ₪538.50', () => {
    const value = lineValueAgorot(15, 3590);
    expect(value).toBe(53850);
    expect(agorotToIlsString(value)).toBe('538.50');
  });

  it('formats ILS for both locales', () => {
    expect(formatILS(53850, 'en')).toContain('538.50');
    expect(formatILS(53850, 'en')).toContain('₪');
    expect(formatILS(53850, 'he')).toContain('538.50');
    expect(formatILS(53850, 'he')).toContain('₪');
  });
});

describe('request schemas', () => {
  it('rejects passwords over 72 bytes (bcrypt limit) and under 8 chars', () => {
    expect(passwordSchema.safeParse('short').success).toBe(false);
    expect(passwordSchema.safeParse('a'.repeat(72)).success).toBe(true);
    expect(passwordSchema.safeParse('a'.repeat(73)).success).toBe(false);
    // 40 Hebrew letters = 80 bytes in UTF-8
    expect(passwordSchema.safeParse('א'.repeat(40)).success).toBe(false);
  });

  it('creates plain products only: kind and packSize are no longer accepted', () => {
    const base = { clientOpId: 'op-12345678', barcode: '7290000000001', name: 'Beer', unitPriceAgorot: 1200 };
    expect(createProductSchema.safeParse({ ...base }).success).toBe(true);
    expect(createProductSchema.safeParse({ ...base, unitLabel: '1/6' }).success).toBe(true);
    expect(createProductSchema.safeParse({ ...base, kind: 'PACK' }).success).toBe(false);
    expect(createProductSchema.safeParse({ ...base, kind: 'PACK', packSize: 6 }).success).toBe(false);
    expect(createProductSchema.safeParse({ ...base, kind: 'UNIT' }).success).toBe(false);
    expect(createProductSchema.safeParse({ ...base, packSize: 6 }).success).toBe(false);
  });

  it('validates quantity operations', () => {
    const id = { clientOpId: 'op-12345678' };
    expect(quantityOperationSchema.safeParse({ ...id, op: 'ADD', amount: 5 }).success).toBe(true);
    expect(quantityOperationSchema.safeParse({ ...id, op: 'ADD' }).success).toBe(false);
    expect(quantityOperationSchema.safeParse({ ...id, op: 'ADD', amount: 5, packs: 1 }).success).toBe(false);
    // packs need the pack barcode
    expect(quantityOperationSchema.safeParse({ ...id, op: 'ADD', packs: 1 }).success).toBe(false);
    expect(
      quantityOperationSchema.safeParse({ ...id, op: 'ADD', packs: 1, singles: 2, barcodeUsed: '729' }).success,
    ).toBe(true);
    // SET / CORRECT need expectedVersion; CORRECT needs a reason
    expect(quantityOperationSchema.safeParse({ ...id, op: 'SET', quantity: 4 }).success).toBe(false);
    expect(quantityOperationSchema.safeParse({ ...id, op: 'SET', quantity: 4, expectedVersion: 2 }).success).toBe(true);
    expect(quantityOperationSchema.safeParse({ ...id, op: 'CORRECT', quantity: 4, expectedVersion: 2 }).success).toBe(false);
    expect(
      quantityOperationSchema.safeParse({ ...id, op: 'CORRECT', quantity: 4, expectedVersion: 2, reason: 'recount' }).success,
    ).toBe(true);
  });

  it('only allows pack links of 2 to 1000 units', () => {
    const base = { clientOpId: 'op-12345678', barcode: '729' };
    expect(addPackLinkSchema.safeParse({ ...base, unitsPerScan: 1 }).success).toBe(false);
    expect(addPackLinkSchema.safeParse({ ...base, unitsPerScan: 6 }).success).toBe(true);
    expect(addPackLinkSchema.safeParse({ ...base, unitsPerScan: 1000 }).success).toBe(true);
    expect(addPackLinkSchema.safeParse({ ...base, unitsPerScan: 1001 }).success).toBe(false);
  });

  it('requires expectedVersion for name/price edits', () => {
    const edit = { clientOpId: 'op-12345678', name: 'Milk' };
    expect(updateProductSchema.safeParse(edit).success).toBe(false);
    expect(updateProductSchema.safeParse({ ...edit, expectedVersion: 0 }).success).toBe(true);
    expect(updateProductSchema.safeParse({ clientOpId: 'op-12345678', expectedVersion: 0 }).success).toBe(false);
  });
});

describe('error codes and settings', () => {
  it('maps every error code to an HTTP status', () => {
    for (const code of ERROR_CODES) expect(ERROR_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
  });

  it('provides defaults for the settings Wave 1 reads', () => {
    const defaults = defaultSettings();
    expect(defaults['inventory.allowNegative']).toBe(false);
    expect(defaults['app.timezone']).toBe('Asia/Jerusalem');
  });
});
