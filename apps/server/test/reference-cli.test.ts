import { describe, expect, it } from 'vitest';
import { FIRST_SYNC_ORDER, parseCliArgs } from '../src/modules/reference/cli-args.js';
import { HttpStatusError, isTransientFailure, withRetry } from '../src/modules/reference/net/http.js';
import { offlineError } from './helpers/reference-fixtures.js';

describe('reference CLI arguments', () => {
  it('runs every source but the GS1 slot when none is named, the team first and the world food dump last', () => {
    expect(FIRST_SYNC_ORDER).toEqual([
      'LOCAL',
      'PRICE_FILE',
      'BARCODE_OF_ISRAEL',
      'OPEN_PRODUCTS_FACTS',
      'OPEN_BEAUTY_FACTS',
      'OPEN_PET_FOOD_FACTS',
      'OPEN_FOOD_FACTS',
    ]);
    expect(parseCliArgs(['sync'])).toMatchObject({ command: 'sync', sources: [], force: false, offSampleMb: null });
  });

  it('takes --source <id>, --source=<id> (any case, repeatable) and the older positional form', () => {
    expect(parseCliArgs(['sync', '--source', 'PRICE_FILE']).sources).toEqual(['PRICE_FILE']);
    expect(parseCliArgs(['sync', '--source=open_food_facts', '-s', 'barcode_of_israel']).sources).toEqual(['OPEN_FOOD_FACTS', 'BARCODE_OF_ISRAEL']);
    expect(parseCliArgs(['sync', 'PRICE_FILE', 'PRICE_FILE']).sources).toEqual(['PRICE_FILE']); // no duplicates
  });

  it('takes --force and --off-sample-mb, and rejects what it does not know', () => {
    expect(parseCliArgs(['sync', '--force', '--off-sample-mb=50'])).toMatchObject({ force: true, offSampleMb: 50 });
    expect(() => parseCliArgs(['sync', '--source', 'WIZSTORE'])).toThrow(/Unknown source/);
    expect(() => parseCliArgs(['sync', '--source'])).toThrow(/Unknown source/);
    expect(() => parseCliArgs(['sync', '--nope'])).toThrow(/Unknown option/);
    expect(() => parseCliArgs(['sync', '--off-sample-mb=abc'])).toThrow(/positive number/);
    expect(() => parseCliArgs(['sync', 'stray'])).toThrow(/Unexpected argument/);
    expect(() => parseCliArgs(['explode'])).toThrow(/Unknown command/);
  });

  it('lookup and search keep their words; status is the default command', () => {
    expect(parseCliArgs(['lookup', '7290000066318', '123'])).toMatchObject({ command: 'lookup', rest: ['7290000066318', '123'] });
    expect(parseCliArgs(['search', 'במבה אסם', '5'])).toMatchObject({ command: 'search', rest: ['במבה אסם', '5'] });
    expect(parseCliArgs([]).command).toBe('status');
  });
});

describe('retry of transient failures', () => {
  it('retries the network, timeouts, 429 and 5xx, but not a 4xx', () => {
    expect(isTransientFailure(offlineError())).toBe(true);
    expect(isTransientFailure(new DOMException('x', 'TimeoutError'))).toBe(true);
    expect(isTransientFailure(new HttpStatusError(503, 'https://a.example/x'))).toBe(true);
    expect(isTransientFailure(new HttpStatusError(429, 'https://a.example/x'))).toBe(true);
    expect(isTransientFailure(new HttpStatusError(404, 'https://a.example/x'))).toBe(false);
    expect(isTransientFailure(new Error('parse error'))).toBe(false);
  });

  it('tries again with a growing wait, then succeeds; stops after the last try; never retries a permanent error', async () => {
    let calls = 0;
    const retried: number[] = [];
    const ok = await withRetry(
      () => {
        calls += 1;
        return calls < 3 ? Promise.reject(offlineError()) : Promise.resolve('done');
      },
      { attempts: 3, delayMs: 0, onRetry: (_e, n) => retried.push(n) },
    );
    expect(ok).toBe('done');
    expect(calls).toBe(3);
    expect(retried).toEqual([1, 2]);

    calls = 0;
    await expect(
      withRetry(
        () => {
          calls += 1;
          return Promise.reject(offlineError());
        },
        { attempts: 3, delayMs: 0 },
      ),
    ).rejects.toBeInstanceOf(TypeError);
    expect(calls).toBe(3);

    calls = 0;
    await expect(
      withRetry(
        () => {
          calls += 1;
          return Promise.reject(new HttpStatusError(404, 'https://a.example/x'));
        },
        { attempts: 3, delayMs: 0 },
      ),
    ).rejects.toBeInstanceOf(HttpStatusError);
    expect(calls).toBe(1);

    calls = 0;
    const controller = new AbortController();
    controller.abort();
    await expect(
      withRetry(
        () => {
          calls += 1;
          return Promise.reject(offlineError());
        },
        { attempts: 3, delayMs: 0, signal: controller.signal },
      ),
    ).rejects.toBeTruthy();
    expect(calls).toBe(1); // cancelled: no second try
  });
});
