import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GUN_GAP_MS, GUN_IDLE_SUBMIT_MS, ScanField } from '../src/features/scanner/ScanField';
import type { ScanFieldProps } from '../src/features/scanner/ScanField';
import { beep, vibrate } from '../src/features/scanner/feedback';
import i18n from '../src/i18n';

vi.mock('../src/features/scanner/feedback', () => ({ beep: vi.fn(), vibrate: vi.fn(), unlockAudio: vi.fn() }));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

const GOOD = '5901234123457'; // a valid EAN-13
const BAD = '5901234123450'; // right length, wrong check digit

/** A field whose clock the test moves: `send(text, gapMs)` presses the keys `gapMs` apart. */
function setup(props: Partial<ScanFieldProps> = {}) {
  let clock = 1000;
  const onScan = vi.fn();
  const view = render(<ScanField onScan={onScan} holdFocus={false} now={() => clock} {...props} />);
  const input = screen.getByTestId<HTMLInputElement>('scan-input');
  let typed = '';
  const press = (key: string, gap: number) => {
    clock += gap;
    fireEvent.keyDown(input, { key });
  };
  const send = (text: string, gap: number) => {
    for (const ch of text) {
      press(ch, gap);
      typed += ch;
      fireEvent.change(input, { target: { value: typed } });
    }
  };
  return {
    onScan,
    input,
    view,
    send,
    press,
    reset: () => {
      typed = '';
    },
  };
}

describe('ScanField: a barcode scanner in keyboard mode', () => {
  it('a burst of fast keys followed by Enter is ONE scanner read, and the field is empty again', () => {
    const { onScan, input, send, press } = setup();
    send(GOOD, 5); // a scanner types a character every few ms
    expect(onScan).not.toHaveBeenCalled(); // nothing until the read is complete
    press('Enter', 5);
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledWith(GOOD, 'scanner');
    expect(input.value).toBe('');
  });

  it('a scanner with a Tab suffix works, and Tab does not move the focus away', () => {
    const { onScan, input, send, press } = setup();
    send(GOOD, 4);
    press('Tab', 4);
    expect(onScan).toHaveBeenCalledWith(GOOD, 'scanner');
    expect(document.activeElement).toBe(input);
  });

  it('a scanner with NO suffix: a fast burst then ~80 ms of silence is a complete read', () => {
    const { onScan, send } = setup();
    send(GOOD, 6);
    act(() => {
      vi.advanceTimersByTime(GUN_IDLE_SUBMIT_MS - 1);
    });
    expect(onScan).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledWith(GOOD, 'scanner');
  });

  it('a new key within the idle time keeps the read going (no early submit of half a code)', () => {
    const { onScan, send } = setup();
    send(GOOD.slice(0, 6), 6);
    act(() => {
      vi.advanceTimersByTime(60);
    });
    send(GOOD.slice(6), 6);
    act(() => {
      vi.advanceTimersByTime(GUN_IDLE_SUBMIT_MS + 5);
    });
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledWith(GOOD, 'scanner');
  });

  it('a wrong check digit in a scanner read is a misread: error beep, a message, nothing is used; the SAME code a second time is accepted', () => {
    const { onScan, input, send, press, reset } = setup();
    send(BAD, 5);
    press('Enter', 5);
    expect(onScan).not.toHaveBeenCalled();
    expect(beep).toHaveBeenCalledWith('error');
    expect(vibrate).toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/check digit/);
    expect(input.value).toBe(''); // cleared: the next scan starts clean

    reset();
    send(BAD, 5);
    press('Enter', 5);
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledWith(BAD, 'scanner'); // a shop-internal code that really has no valid check digit
  });
});

describe('ScanField: human typing', () => {
  it('slow keys are typing, not a scanner: no auto-submit however long the pause, Enter confirms it as "typed"', () => {
    const { onScan, send, press } = setup();
    send(GOOD, GUN_GAP_MS * 6);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(onScan).not.toHaveBeenCalled();
    press('Enter', 400);
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledWith(GOOD, 'typed');
  });

  it('"Look up" submits what was typed (spaces removed) and clears the field', () => {
    const { onScan, input, send } = setup();
    send('5901234 123457', 300);
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    expect(onScan).toHaveBeenCalledWith(GOOD, 'typed');
    expect(input.value).toBe('');
  });

  it('asks for a barcode when the field is empty', () => {
    const { onScan } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    expect(screen.getByRole('alert').textContent).toBe('Type a barcode');
    expect(onScan).not.toHaveBeenCalled();
  });

  it('warns ONCE about a wrong check digit when typed, then "Use it anyway" lets the person continue', () => {
    const { onScan, send } = setup();
    send(BAD, 300);
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    expect(screen.getByText(/check digit does not match/)).toBeTruthy();
    expect(onScan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use it anyway' }));
    expect(onScan).toHaveBeenCalledWith(BAD, 'typed');
  });

  it('codes that are not GS1 numbers (letters) are never nagged about', () => {
    const { onScan, send, press } = setup();
    send('SKU-42B', 300);
    press('Enter', 300);
    expect(onScan).toHaveBeenCalledWith('SKU-42B', 'typed');
  });
});

describe('ScanField: keyboard mode', () => {
  it('scanner mode asks for NO on-screen keyboard (inputmode none, never numeric); "Type manually" brings it back, ABC switches to letters', async () => {
    vi.useRealTimers();
    setup();
    const input = screen.getByTestId('scan-input');
    expect(input.getAttribute('inputmode')).toBe('none');
    expect(screen.getByRole('status').textContent).toBe('Scanner ready');

    await userEvent.click(screen.getByTestId('scan-manual-toggle'));
    expect(input.getAttribute('inputmode')).toBe('numeric');
    await userEvent.click(screen.getByTestId('scan-letters-toggle'));
    expect(input.getAttribute('inputmode')).toBe('text');
    expect(document.activeElement).toBe(input); // focused again so the browser applies the new keyboard
    await userEvent.click(screen.getByTestId('scan-manual-toggle'));
    expect(input.getAttribute('inputmode')).toBe('none');
    expect(screen.queryByTestId('scan-letters-toggle')).toBeNull();
  });
});

describe('ScanField: always focused', () => {
  it('is focused as soon as the page opens', () => {
    const { input } = setup();
    expect(document.activeElement).toBe(input);
  });

  it('takes the focus back after the first tap anywhere (iOS needs a gesture), and after a tap on a button', () => {
    const { input } = setup();
    input.blur();
    expect(document.activeElement).not.toBe(input);
    fireEvent.pointerDown(document.body);
    expect(document.activeElement).toBe(input);

    const other = document.createElement('button');
    document.body.appendChild(other);
    other.focus();
    fireEvent.click(other);
    act(() => {
      vi.advanceTimersByTime(5);
    });
    expect(document.activeElement).toBe(input);
    other.remove();
  });

  it('takes the focus back when the page comes back (tab switch) and when the window regains focus', () => {
    const { input } = setup();
    input.blur();
    fireEvent(document, new Event('visibilitychange'));
    expect(document.activeElement).toBe(input);
    input.blur();
    fireEvent(window, new Event('focus'));
    expect(document.activeElement).toBe(input);
  });

  it('takes the focus back after a toast or a finished scan (focusSignal), and when it is simply lost', () => {
    const { input, view } = setup();
    input.blur();
    view.rerender(<ScanField onScan={vi.fn()} holdFocus={false} focusSignal="toast 1" />);
    expect(document.activeElement).toBe(input);

    input.blur();
    act(() => {
      vi.advanceTimersByTime(5); // the blur handler: nothing else has the focus, so the field takes it
    });
    expect(document.activeElement).toBe(input);
  });

  it('while a sheet is open the sheet owns the keyboard: the field lets go and is NOT refocused; it is focused again when the sheet closes', () => {
    const { input, view } = setup();
    expect(document.activeElement).toBe(input);
    view.rerender(<ScanField onScan={vi.fn()} holdFocus />);
    expect(document.activeElement).not.toBe(input);
    expect(screen.getByRole('status').textContent).toBe('Counting…');
    fireEvent.pointerDown(document.body);
    act(() => {
      vi.advanceTimersByTime(5);
    });
    expect(document.activeElement).not.toBe(input);

    view.rerender(<ScanField onScan={vi.fn()} holdFocus={false} />);
    expect(document.activeElement).toBe(input);
  });

  it('a tap inside another text field (a sheet input) does not steal the focus', () => {
    const { input } = setup();
    const other = document.createElement('input');
    document.body.appendChild(other);
    other.focus();
    fireEvent.pointerDown(other);
    fireEvent.click(other);
    act(() => {
      vi.advanceTimersByTime(5);
    });
    expect(document.activeElement).toBe(other);
    expect(document.activeElement).not.toBe(input);
    other.remove();
  });
});
