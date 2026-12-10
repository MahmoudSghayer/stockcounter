import { useCallback, useEffect, useRef } from 'react';

/**
 * A stable callback that runs `fn` at most once per `ms`: the first call runs at once, calls inside the window collapse
 * into ONE trailing run at the end of the window (so the last event is never lost, and a burst of scans costs one refetch).
 * Pending work is cancelled on unmount.
 */
export function useThrottledCallback(fn: () => void, ms: number): () => void {
  const fnRef = useRef(fn);
  const lastRun = useRef(Number.NEGATIVE_INFINITY);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    fnRef.current = fn;
  });
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    },
    [],
  );

  return useCallback(() => {
    const wait = lastRun.current + ms - Date.now();
    if (wait <= 0) {
      lastRun.current = Date.now();
      fnRef.current();
    } else if (timer.current === undefined) {
      timer.current = setTimeout(() => {
        timer.current = undefined;
        lastRun.current = Date.now();
        fnRef.current();
      }, wait);
    }
  }, [ms]);
}
