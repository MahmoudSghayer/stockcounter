import { describe, expect, it } from 'vitest';
import { SCAN_COOLDOWN_MS } from '@stockcounter/shared';
import { cameraPrecheck, classifyCameraError, isFatalCameraError } from '../src/features/scanner/cameraErrors';
import { ScanGate } from '../src/features/scanner/scanGate';

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => void (now += ms) };
}

describe('ScanGate: the 2.5 s cooldown per code', () => {
  it('accepts a code once, then ignores it for 2.5 s; a different code is accepted at once', () => {
    expect(SCAN_COOLDOWN_MS).toBe(2500);
    const c = clock();
    const gate = new ScanGate(SCAN_COOLDOWN_MS, c.now, false);
    expect(gate.accept('7290000000015')).toBe(true);
    c.advance(100);
    expect(gate.accept('7290000000015')).toBe(false); // the same label, next frame
    expect(gate.accept('5901234123457')).toBe(true); // another product: no waiting
    c.advance(2399); // 2.499 s after the first read
    expect(gate.accept('7290000000015')).toBe(false);
    c.advance(2);
    expect(gate.accept('7290000000015')).toBe(true); // 2.5 s later: counts again
  });

  it('slides while the label stays in view: it is re-read only after 2.5 s WITHOUT seeing it', () => {
    const c = clock();
    const gate = new ScanGate(SCAN_COOLDOWN_MS, c.now); // sliding by default
    expect(gate.accept('A1')).toBe(true);
    for (let i = 0; i < 100; i += 1) {
      c.advance(110); // 11 s of frames with the label still in front of the camera
      expect(gate.accept('A1')).toBe(false);
    }
    c.advance(2499);
    expect(gate.accept('A1')).toBe(false);
    c.advance(2501); // out of view for more than 2.5 s
    expect(gate.accept('A1')).toBe(true);
  });

  it('touch() restarts a cooldown (the sheet just closed) and forget() lifts it (the request failed)', () => {
    const c = clock();
    const gate = new ScanGate(SCAN_COOLDOWN_MS, c.now);
    gate.accept('B2');
    c.advance(2400);
    gate.touch('B2');
    c.advance(200);
    expect(gate.accept('B2')).toBe(false);
    gate.forget('B2');
    expect(gate.accept('B2')).toBe(true);
    gate.reset();
    expect(gate.accept('B2')).toBe(true);
  });
});

describe('camera error classification', () => {
  const err = (name: string) => Object.assign(new Error('x'), { name });

  it('maps what getUserMedia throws to a cause the screen can explain', () => {
    expect(classifyCameraError(err('NotAllowedError'), true)).toBe('denied');
    expect(classifyCameraError(err('PermissionDeniedError'), true)).toBe('denied');
    expect(classifyCameraError(err('SecurityError'), false)).toBe('insecure');
    expect(classifyCameraError(err('SecurityError'), true)).toBe('denied');
    expect(classifyCameraError(err('NotFoundError'), true)).toBe('no-camera');
    expect(classifyCameraError(err('OverconstrainedError'), true)).toBe('no-camera');
    expect(classifyCameraError(err('NotReadableError'), true)).toBe('busy');
    expect(classifyCameraError(err('AbortError'), true)).toBe('busy');
    expect(classifyCameraError(err('TypeError'), true)).toBe('unsupported');
    expect(classifyCameraError(err('Whatever'), true)).toBe('unknown');
    expect(classifyCameraError('nope', true)).toBe('unknown');
    expect(classifyCameraError(null, true)).toBe('unknown');
  });

  it('checks the page before asking: plain http is "insecure" and never reaches the permission prompt', () => {
    expect(cameraPrecheck({ isSecureContext: false, hasGetUserMedia: false })).toBe('insecure');
    expect(cameraPrecheck({ isSecureContext: false, hasGetUserMedia: true })).toBe('insecure');
    expect(cameraPrecheck({ isSecureContext: true, hasGetUserMedia: false })).toBe('unsupported');
    expect(cameraPrecheck({ isSecureContext: true, hasGetUserMedia: true })).toBeNull();
  });

  it('retrying with other constraints only makes sense for a missing or odd camera', () => {
    for (const kind of ['denied', 'insecure', 'busy', 'unsupported'] as const) expect(isFatalCameraError(kind)).toBe(true);
    for (const kind of ['no-camera', 'unknown'] as const) expect(isFatalCameraError(kind)).toBe(false);
  });
});
