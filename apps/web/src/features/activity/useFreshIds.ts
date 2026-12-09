import { useCallback, useEffect, useRef, useState } from 'react';

/** Remembers ids for a few seconds (to highlight just-arrived events); every timer is cleared on unmount. */
export function useFreshIds(durationMs = 8000): { fresh: ReadonlySet<string>; mark: (id: string) => void } {
  const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set());
  const timers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const mark = useCallback(
    (id: string) => {
      setFresh((previous) => new Set(previous).add(id));
      const timer = setTimeout(() => {
        timers.current.delete(timer);
        setFresh((previous) => {
          const next = new Set(previous);
          next.delete(id);
          return next;
        });
      }, durationMs);
      timers.current.add(timer);
    },
    [durationMs],
  );

  return { fresh, mark };
}
