/**
 * Feedback for a successful read: a beep (WebAudio, no sound file), a short vibration. Browsers only allow audio after
 * a user gesture, so `unlockAudio()` is called from the first tap on the page.
 */
let audio: AudioContext | null = null;

function audioContext(): AudioContext | null {
  try {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    audio ??= new Ctor();
    return audio;
  } catch {
    return null;
  }
}

/** Call from a click/tap handler (iOS keeps audio locked until then). */
export function unlockAudio(): void {
  const context = audioContext();
  if (context?.state === 'suspended') void context.resume().catch(() => undefined);
}

/** `ok` = one short high beep; `error` = a lower double beep. */
export function beep(kind: 'ok' | 'error' = 'ok'): void {
  const context = audioContext();
  if (!context) return;
  try {
    const tones = kind === 'ok' ? [{ at: 0, freq: 1175, length: 0.11 }] : [{ at: 0, freq: 330, length: 0.12 }, { at: 0.17, freq: 262, length: 0.16 }];
    for (const tone of tones) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const start = context.currentTime + tone.at;
      oscillator.type = 'sine';
      oscillator.frequency.value = tone.freq;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.35, start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + tone.length);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(start);
      oscillator.stop(start + tone.length + 0.02);
    }
  } catch {
    // a missing beep must never break scanning
  }
}

/** iPhone Safari has no vibration API: this is a no-op there. */
export function vibrate(pattern: number | number[] = 60): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // ignore
  }
}
