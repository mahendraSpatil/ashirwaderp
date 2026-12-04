import { useEffect, useState } from 'react';
import { pingServer } from '@/services/api';

/**
 * Wakes the backend as soon as the page opens. If it hasn't answered within 2.5 s it is probably
 * asleep (Render free plan), so explain the wait instead of leaving a silent spinner.
 */
export default function ServerWakeNotice() {
  const [state, setState] = useState<'checking' | 'slow' | 'ready'>('checking');

  useEffect(() => {
    let done = false;
    const slowTimer = window.setTimeout(() => !done && setState('slow'), 2500);
    const attempt = async (tries: number): Promise<void> => {
      if (await pingServer()) {
        done = true;
        setState('ready');
        return;
      }
      if (tries > 0) {
        await new Promise((r) => setTimeout(r, 5000));
        return attempt(tries - 1);
      }
    };
    attempt(12);
    return () => {
      done = true;
      window.clearTimeout(slowTimer);
    };
  }, []);

  if (state !== 'slow') return null;
  return (
    <div
      role="status"
      className="fixed bottom-5 left-1/2 -translate-x-1/2 z-[200] flex items-center gap-3 px-4 py-3 rounded-2xl bg-white border border-beige-200 shadow-soft text-sm text-ink-600 animate-fade-in"
    >
      <span className="w-4 h-4 border-2 border-terracotta-200 border-t-terracotta-500 rounded-full animate-spin" />
      <span>Waking up the server… this can take up to a minute after a quiet period.</span>
    </div>
  );
}
