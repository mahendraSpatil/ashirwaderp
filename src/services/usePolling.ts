import { useEffect, useRef } from 'react';

/**
 * Calls `fn` every `intervalMs`, but:
 *  - never starts a new call while the previous one is still running,
 *  - pauses while the browser tab is hidden,
 *  - refreshes immediately when the tab becomes visible again.
 * The first load is left to the caller.
 */
export function usePolling(fn: () => Promise<unknown> | unknown, intervalMs: number) {
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    let inFlight = false;
    const tick = async () => {
      if (inFlight || document.visibilityState === 'hidden') return;
      inFlight = true;
      try {
        await fnRef.current();
      } finally {
        inFlight = false;
      }
    };
    const id = window.setInterval(tick, intervalMs);
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [intervalMs]);
}

/** Returns true (and remembers the value) only when `value` differs from the last one seen for `key`. */
export function useChangeDetector() {
  const last = useRef<Record<string, string>>({});
  return (key: string, value: unknown) => {
    const json = JSON.stringify(value);
    if (last.current[key] === json) return false;
    last.current[key] = json;
    return true;
  };
}
