import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { isValidGtin } from '@stockcounter/shared';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import { inputClass } from '../../components/ui/Field';
import { cn } from '../../components/ui/cn';
import { beep, vibrate } from './feedback';

/** Lengths of a GS1 number (EAN-8, UPC-A, EAN-13, GTIN-14): only these are checked for a valid check digit. */
const GS1_LENGTHS = new Set([8, 12, 13, 14]);

/** Keys closer together than this come from a scanner, not from a finger (a scanner sends a character every 1-10 ms). */
export const GUN_GAP_MS = 30;
/** This many fast gaps in a row (a burst of 4+ characters) mark the input as a scanner read. */
export const GUN_MIN_FAST_GAPS = 3;
/** A scanner that sends no Enter/Tab: a burst followed by this much silence is a complete read. */
export const GUN_IDLE_SUBMIT_MS = 80;

export type ScanSource = 'scanner' | 'typed';

export interface ScanFieldProps {
  /** A complete barcode: from a scanner burst (`scanner`) or typed and confirmed by a person (`typed`). */
  onScan: (barcode: string, source: ScanSource) => void;
  /** A sheet is open: it owns the keyboard, the field lets go of the focus and takes it back when the sheet closes. */
  holdFocus: boolean;
  /** Changes whenever the page wants the field focused again (a toast appeared, a scan finished). */
  focusSignal?: unknown;
  /** The clock in ms (tests move it). */
  now?: () => number;
}

const isEditable = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

const clean = (text: string): string => text.replace(/\s+/g, '');

/**
 * The barcode field of the scanner page, built for a Bluetooth/USB barcode scanner in keyboard (HID) mode, and still fine for
 * typing:
 *  - It is ALWAYS focused while the page is in front: after the first tap (iOS needs a gesture), after a toast, after a sheet
 *    closes, after a tab or app switch. While a sheet is open the sheet has the keyboard.
 *  - A scan arrives as keys a few ms apart followed by Enter (or Tab, or nothing: then ~80 ms of silence ends it). Fast keys
 *    mean a scanner, slow keys a person. A person confirms with Enter or "Look up".
 *  - By default it asks for NO on-screen keyboard (`inputMode="none"`: the scanner is a hardware keyboard, and a soft keyboard
 *    would cover the screen). "Type manually" brings the soft keyboard back.
 *  - A wrong check digit is a misread: error beep + message and the read is NOT used, unless the same code comes a second time.
 */
export function ScanField({ onScan, holdFocus, focusSignal, now = () => performance.now() }: ScanFieldProps) {
  const { t } = useTranslation('scanner');
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState('');
  const [manual, setManual] = useState(false);
  const [letters, setLetters] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warned, setWarned] = useState<string | null>(null);

  const valueRef = useRef('');
  const warnedRef = useRef<string | null>(null);
  const holdRef = useRef(holdFocus);
  const lastKeyAt = useRef<number | null>(null);
  const fastRun = useRef(0);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onScanRef = useRef(onScan);
  useEffect(() => {
    onScanRef.current = onScan;
    holdRef.current = holdFocus;
  });

  const clearIdle = useCallback(() => {
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = null;
  }, []);

  const focusInput = useCallback(() => {
    const input = inputRef.current;
    if (input && !holdRef.current && document.activeElement !== input) input.focus({ preventScroll: true });
  }, []);

  const submit = useCallback(
    (raw: string, source: ScanSource): void => {
      clearIdle();
      lastKeyAt.current = null;
      fastRun.current = 0;
      const code = clean(raw);
      if (code === '') {
        if (source === 'typed') setError(t('manual.required'));
        return;
      }
      const suspicious = /^\d+$/.test(code) && GS1_LENGTHS.has(code.length) && !isValidGtin(code);
      if (suspicious && warnedRef.current !== code) {
        warnedRef.current = code;
        setWarned(code);
        setError(t('manual.checkDigit'));
        beep('error');
        vibrate([80, 60, 80]);
        if (source === 'scanner') {
          // A misread: clear it so the next scan starts clean (scanning the same code again uses it).
          valueRef.current = '';
          setValue('');
        }
        return;
      }
      warnedRef.current = null;
      setWarned(null);
      setError(null);
      valueRef.current = '';
      setValue('');
      onScanRef.current(code, source);
    },
    [clearIdle, t],
  );

  /** Gap since the previous key; keeps the run of fast gaps. Returns whether this is a scanner burst so far. */
  const tick = (): boolean => {
    const at = now();
    const gap = lastKeyAt.current === null ? Infinity : at - lastKeyAt.current;
    lastKeyAt.current = at;
    fastRun.current = gap < GUN_GAP_MS ? fastRun.current + 1 : 0;
    return fastRun.current >= GUN_MIN_FAST_GAPS;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const burst = tick();
    if (event.key === 'Enter') {
      event.preventDefault();
      submit(valueRef.current, burst ? 'scanner' : 'typed');
    } else if (event.key === 'Tab' && burst && clean(valueRef.current) !== '') {
      event.preventDefault(); // a scanner configured with a Tab suffix: the read is complete, the focus stays here
      submit(valueRef.current, 'scanner');
    }
  };

  const onChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const next = event.target.value;
    valueRef.current = next;
    setValue(next);
    setError(null);
    clearIdle();
    // A scanner with no suffix: a fast burst followed by silence is a complete read.
    if (fastRun.current >= GUN_MIN_FAST_GAPS && clean(next).length >= 4) {
      idleTimer.current = setTimeout(() => submit(valueRef.current, 'scanner'), GUN_IDLE_SUBMIT_MS);
    }
  };

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    submit(valueRef.current, 'typed');
  };

  // Focus: now, whenever a sheet closes, and whenever the page asks.
  useEffect(() => {
    if (holdFocus) inputRef.current?.blur();
    else focusInput();
  }, [holdFocus, focusSignal, focusInput]);

  // Soft keyboard on/off: the browser only changes the keyboard when the field is focused again.
  useEffect(() => {
    const input = inputRef.current;
    if (!input || holdRef.current) return;
    input.blur();
    input.focus({ preventScroll: true });
  }, [manual, letters]);

  // The first tap anywhere (iOS needs a user gesture before focus works), a return to the tab or the app, a tap on a button.
  useEffect(() => {
    const onPointerDown = (event: Event): void => {
      if (!isEditable(event.target)) focusInput();
    };
    const onClick = (event: Event): void => {
      if (!isEditable(event.target)) setTimeout(focusInput, 0);
    };
    const onVisible = (): void => {
      if (!document.hidden) focusInput();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', focusInput);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', focusInput);
      if (idleTimer.current) clearTimeout(idleTimer.current);
    };
  }, [focusInput]);

  const warning = warned !== null && warned === clean(value);

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-3 rounded-3xl bg-white p-4 shadow-sm ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700" data-testid="scan-field">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="scan-barcode" className="text-base font-semibold">
          {manual ? t('gun.titleManual') : t('gun.title')}
        </label>
        <span role="status" className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
          {holdFocus ? t('gun.busy') : t('gun.ready')}
        </span>
      </div>
      <input
        ref={inputRef}
        id="scan-barcode"
        value={value}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onBlur={() => {
          setTimeout(() => {
            if (document.activeElement === null || document.activeElement === document.body) focusInput();
          }, 0);
        }}
        // NO numeric keyboard in scanner mode: the scanner is a hardware keyboard, and iOS hides the soft keyboard when one is connected.
        inputMode={manual ? (letters ? 'text' : 'numeric') : 'none'}
        enterKeyHint="go"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        dir="ltr"
        placeholder={t('gun.placeholder')}
        aria-label={t('manual.label')}
        aria-invalid={error ? true : undefined}
        data-testid="scan-input"
        className={cn(inputClass, 'min-h-20 text-center text-3xl font-bold tabular')}
      />
      {error ? (
        <p role="alert" className="rounded-xl bg-amber-50 p-3 text-sm font-medium text-amber-900 dark:bg-amber-950/50 dark:text-amber-100">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" size="lg" className="flex-1">
          {warning ? t('manual.useAnyway') : t('manual.submit')}
        </Button>
        <Button size="lg" variant={manual ? 'primary' : 'secondary'} aria-pressed={manual} onClick={() => setManual((m) => !m)} data-testid="scan-manual-toggle">
          <Icon name="keyboard" />
          {manual ? t('gun.backToScanner') : t('gun.typeManually')}
        </Button>
        {manual ? (
          <Button
            size="lg"
            variant="secondary"
            onClick={() => setLetters((l) => !l)}
            aria-label={letters ? t('manual.keyboardNumeric') : t('manual.keyboardText')}
            data-testid="scan-letters-toggle"
          >
            {letters ? '123' : 'ABC'}
          </Button>
        ) : null}
      </div>
    </form>
  );
}
