import { useCallback, useEffect, useRef } from 'react';

/**
 * A function with a permanent identity that always calls the latest `fn`.
 *
 * The shared `Sheet` re-runs its focus handling whenever its `onClose` prop changes identity, which moves focus to the
 * dialog panel: an inline `onClose={() => ...}` in a parent that re-renders (a live update arrives while the user is
 * typing in the sheet) would steal focus from the input. Pass a stable callback to every `Sheet` instead.
 */
export function useStableCallback<Args extends unknown[], Result>(fn: (...args: Args) => Result): (...args: Args) => Result {
  const ref = useRef(fn);
  useEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: Args) => ref.current(...args), []);
}
