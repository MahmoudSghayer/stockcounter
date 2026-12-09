import { describe, expect, it } from 'vitest';
import type { ActivityEventDto } from '@stockcounter/shared';
import { describeChange, formatDelta, summarizeValue, toneOf } from '../src/features/activity/describe';
import { addDays, dayPartsInZone, isReversedRange, rangeForPreset, startOfToday, toDateInputValue, zonedMidnight } from '../src/features/activity/dateRange';
import { actionParam, buildAuditParams, DEFAULT_ACTIVITY_FILTERS, eventMatches } from '../src/features/activity/filters';
import { createFormatters } from '../src/features/products/kit/format';
import { DEFAULT_LIST_STATE, toSearchParams } from '../src/features/products/listState';
import { makeEvent, toActivity } from './helpers/factories';

const en = createFormatters('en');

describe('business-day boundaries (Asia/Jerusalem)', () => {
  it('finds midnight in winter (UTC+2) and summer (UTC+3)', () => {
    expect(zonedMidnight({ y: 2026, m: 12, d: 7 }).toISOString()).toBe('2026-12-06T22:00:00.000Z');
    expect(zonedMidnight({ y: 2026, m: 7, d: 1 }).toISOString()).toBe('2026-06-30T21:00:00.000Z');
  });

  it('is right across the spring clock change (Friday 27 March 2026, 02:00 → 03:00)', () => {
    expect(zonedMidnight({ y: 2026, m: 3, d: 27 }).toISOString()).toBe('2026-03-26T22:00:00.000Z'); // still +02:00
    expect(zonedMidnight({ y: 2026, m: 3, d: 28 }).toISOString()).toBe('2026-03-27T21:00:00.000Z'); // already +03:00
    // The day of the change is 23 hours long.
    const length = zonedMidnight({ y: 2026, m: 3, d: 28 }).getTime() - zonedMidnight({ y: 2026, m: 3, d: 27 }).getTime();
    expect(length).toBe(23 * 3600 * 1000);
  });

  it('reads the calendar day in the business timezone, not UTC', () => {
    // 23:30 UTC on Dec 6 is already 01:30 on Dec 7 in Jerusalem.
    expect(dayPartsInZone(new Date('2026-12-06T23:30:00.000Z'))).toEqual({ y: 2026, m: 12, d: 7 });
    expect(toDateInputValue(new Date('2026-12-06T23:30:00.000Z'))).toBe('2026-12-07');
    expect(startOfToday(new Date('2026-12-06T23:30:00.000Z')).toISOString()).toBe('2026-12-06T22:00:00.000Z');
  });

  it('adds days across month ends', () => {
    expect(addDays({ y: 2026, m: 12, d: 31 }, 1)).toEqual({ y: 2027, m: 1, d: 1 });
    expect(addDays({ y: 2026, m: 3, d: 1 }, -1)).toEqual({ y: 2026, m: 2, d: 28 });
  });

  it('builds the presets', () => {
    const now = new Date('2026-12-07T10:00:00.000Z');
    expect(rangeForPreset('today', now)).toEqual({ from: '2026-12-06T22:00:00.000Z' });
    expect(rangeForPreset('yesterday', now)).toEqual({ from: '2026-12-05T22:00:00.000Z', to: '2026-12-06T21:59:59.999Z' });
    expect(rangeForPreset('last7', now)).toEqual({ from: '2026-11-30T22:00:00.000Z' }); // today + the 6 days before
    expect(rangeForPreset('last30', now)).toEqual({ from: '2026-11-07T22:00:00.000Z' });
    expect(rangeForPreset('custom', now, { from: '2026-12-01', to: '2026-12-03' })).toEqual({
      from: '2026-11-30T22:00:00.000Z',
      to: '2026-12-03T21:59:59.999Z',
    });
  });

  it('ignores a custom date that is empty or not a real day', () => {
    const now = new Date('2026-12-07T10:00:00.000Z');
    expect(rangeForPreset('custom', now, { from: '', to: '' })).toEqual({});
    expect(rangeForPreset('custom', now, { from: '2026-02-31', to: 'soon' })).toEqual({});
    expect(isReversedRange('2026-12-05', '2026-12-01')).toBe(true);
    expect(isReversedRange('2026-12-01', '2026-12-01')).toBe(false);
    expect(isReversedRange('', '2026-12-01')).toBe(false);
  });
});

describe('describing an event', () => {
  const describe_ = (overrides: Partial<ActivityEventDto>, status?: (s: string) => string) =>
    describeChange({ ...toActivity(makeEvent(overrides)) }, en, status);

  it('quantity events: before → after with the delta', () => {
    expect(describe_({})).toEqual({ previous: '10', next: '15', delta: 5 });
    expect(describe_({ action: 'QTY_REMOVE', qtyBefore: 15, qtyAfter: 12, qtyDelta: -3 })).toEqual({ previous: '15', next: '12', delta: -3 });
  });

  it('price, name, creation, pack links and session status', () => {
    expect(describe_({ action: 'PRICE_CHANGE', qtyBefore: null, qtyAfter: null, qtyDelta: null, priceBeforeAgorot: 650, priceAfterAgorot: 700 })).toEqual({
      previous: '₪6.50',
      next: '₪7.00',
      delta: null,
    });
    expect(describe_({ action: 'PRODUCT_NAME_CHANGE', prevValue: { name: 'Milk' }, newValue: { name: 'Milk 3%' }, qtyBefore: null, qtyAfter: null, qtyDelta: null })).toMatchObject({
      previous: 'Milk',
      next: 'Milk 3%',
    });
    expect(describe_({ action: 'PRODUCT_CREATE', newValue: { name: 'Tahini', unitPriceAgorot: 1250 }, qtyBefore: null, qtyAfter: 0, qtyDelta: null })).toMatchObject({
      previous: null,
      next: '₪12.50',
    });
    expect(describe_({ action: 'PACK_LINK_ADD', newValue: { barcode: '729', unitsPerScan: 6, label: null }, qtyBefore: null, qtyAfter: null, qtyDelta: null })).toMatchObject({
      previous: null,
      next: '729 ×6',
    });
    expect(describe_({ action: 'PACK_LINK_REMOVE', prevValue: { barcode: '729', unitsPerScan: 6, label: null }, qtyBefore: null, qtyAfter: null, qtyDelta: null })).toMatchObject({
      previous: '729 ×6',
      next: null,
    });
    expect(
      describe_({ action: 'SESSION_COMPLETE', prevValue: { status: 'ACTIVE' }, newValue: { status: 'COMPLETED' }, qtyBefore: null, qtyAfter: null, qtyDelta: null }, (s) => s.toLowerCase()),
    ).toMatchObject({ previous: 'active', next: 'completed' });
  });

  it('a scan has no previous or new value, an unknown action falls back to its JSON', () => {
    expect(describe_({ action: 'BARCODE_SCAN', qtyBefore: null, qtyAfter: null, qtyDelta: null })).toEqual({ previous: null, next: null, delta: null });
    expect(describe_({ action: 'SETTINGS_CHANGE', prevValue: { key: 'allowNegative', value: false }, newValue: { key: 'allowNegative', value: true }, qtyBefore: null, qtyAfter: null, qtyDelta: null })).toMatchObject({
      previous: 'key: allowNegative, value: false',
      next: 'key: allowNegative, value: true',
    });
  });

  it('summarizes loose JSON safely', () => {
    expect(summarizeValue(null)).toBeNull();
    expect(summarizeValue('')).toBeNull();
    expect(summarizeValue(42)).toBe('42');
    expect(summarizeValue({ name: 'Milk' })).toBe('Milk');
    expect(summarizeValue({ nested: { a: 1 } })).toBeNull();
    expect(summarizeValue([1, 'a', null])).toBe('1, a');
  });

  it('formats a delta with a real minus sign', () => {
    expect(formatDelta(5, en)).toBe('+5');
    expect(formatDelta(-1200, en)).toBe('−1,200');
    expect(formatDelta(0, en)).toBe('0');
  });

  it('colours the actions that add, remove and correct differently', () => {
    expect(toneOf('QTY_ADD')).toBe('green');
    expect(toneOf('QTY_REMOVE')).toBe('red');
    expect(toneOf('QTY_CORRECTION')).toBe('amber');
    expect(toneOf('BARCODE_SCAN')).toBe('neutral');
  });
});

describe('activity filters', () => {
  it('expands a category to its actions and leaves a single action alone', () => {
    expect(actionParam('')).toBeUndefined();
    expect(actionParam('PRICE_CHANGE')).toBe('PRICE_CHANGE');
    expect(actionParam('cat:QUANTITY')).toBe('QTY_ADD,QTY_REMOVE,QTY_SET,QTY_CORRECTION');
    expect(actionParam('cat:NOPE')).toBeUndefined();
  });

  it('sends only what is set, newest first, 30 per page', () => {
    const now = new Date('2026-12-07T10:00:00.000Z');
    expect(buildAuditParams(DEFAULT_ACTIVITY_FILTERS, now)).toEqual({ from: '2026-12-06T22:00:00.000Z', order: 'desc', page: 1, pageSize: 30 });
    expect(
      buildAuditParams({ ...DEFAULT_ACTIVITY_FILTERS, userId: 'u2', barcode: '729', q: 'x', actionKey: 'cat:QUANTITY', page: 3 }, now),
    ).toMatchObject({ userId: 'u2', barcode: '729', q: 'x', action: 'QTY_ADD,QTY_REMOVE,QTY_SET,QTY_CORRECTION', page: 3 });
  });

  describe('eventMatches (which live events belong on page 1)', () => {
    const event = toActivity(makeEvent({ createdAt: '2026-12-07T09:00:00.000Z' }));
    it('accepts an event inside the range and with the same user, action, barcode and session', () => {
      expect(eventMatches(event, { from: '2026-12-06T22:00:00.000Z' })).toBe(true);
      expect(eventMatches(event, { userId: 'u1', action: 'QTY_ADD,QTY_REMOVE', barcode: '7290000000035', countSessionId: 's1', productId: 'p1' })).toBe(true);
    });
    it('rejects an event outside the range or with another user, action, barcode, session or product', () => {
      expect(eventMatches(event, { from: '2026-12-07T10:00:00.000Z' })).toBe(false);
      expect(eventMatches(event, { to: '2026-12-07T08:00:00.000Z' })).toBe(false);
      expect(eventMatches(event, { userId: 'u2' })).toBe(false);
      expect(eventMatches(event, { action: 'PRICE_CHANGE' })).toBe(false);
      expect(eventMatches(event, { barcode: '1' })).toBe(false);
      expect(eventMatches(event, { countSessionId: 's2' })).toBe(false);
      expect(eventMatches(event, { productId: 'p9' })).toBe(false);
    });
    it('matches the free text like the server: user, name, barcode, reason, product, action (any case)', () => {
      expect(eventMatches(event, { q: 'DANA' })).toBe(true);
      expect(eventMatches(event, { q: 'beer' })).toBe(true);
      expect(eventMatches(event, { q: '72900' })).toBe(true);
      expect(eventMatches(event, { q: 'qty_add' })).toBe(true);
      expect(eventMatches(event, { q: 'wine' })).toBe(false);
    });
  });
});

describe('formatters and list state', () => {
  it('formats money, numbers and dates for both languages', () => {
    expect(en.money(3590)).toBe('₪35.90');
    expect(en.money(null)).toBe('—');
    expect(en.number(1234567)).toBe('1,234,567');
    expect(en.dateTime('2026-12-07T08:15:00.000Z')).toContain('10:15'); // UTC+2 in December
    expect(en.time('2026-12-07T08:15:00.000Z')).toBe('10:15');
    expect(en.date('not a date')).toBe('—');
    const he = createFormatters('he');
    expect(he.money(3590)).toContain('35.90');
    expect(he.time('2026-12-07T08:15:00.000Z')).toBe('10:15');
  });

  it('turns the list state into the products query (empty values are left out)', () => {
    expect(toSearchParams(DEFAULT_LIST_STATE)).toEqual({ sort: 'name', order: 'asc', page: 1, pageSize: 30 });
    expect(toSearchParams({ q: 'milk', kind: 'PACK', sort: 'value', order: 'desc', page: 2 }, 's1')).toEqual({
      q: 'milk',
      kind: 'PACK',
      countSessionId: 's1',
      sort: 'value',
      order: 'desc',
      page: 2,
      pageSize: 30,
    });
  });
});
