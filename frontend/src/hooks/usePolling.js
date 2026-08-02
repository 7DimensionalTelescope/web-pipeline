import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Poll `callback` on an interval, but only while the tab is actually visible.
 *
 * Every panel used to keep its timer running in a background tab, so a page
 * left open all night kept hammering the API (and the pipeline database) with
 * requests nobody was looking at. When the tab comes back into view we refresh
 * once immediately so the user still sees current numbers.
 *
 * @param {() => (void|Promise<void>)} callback  work to run on each tick
 * @param {number} intervalMs                    delay between ticks
 * @param {{ enabled?: boolean, immediate?: boolean }} [options]
 * @returns {{ refresh: () => void, lastUpdated: Date|null, isPaused: boolean }}
 */
export function usePolling(callback, intervalMs, options = {}) {
  const { enabled = true, immediate = true } = options;

  const savedCallback = useRef(callback);
  const timerRef = useRef(null);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [isPaused, setIsPaused] = useState(false);

  useEffect(() => {
    savedCallback.current = callback;
  }, [callback]);

  const run = useCallback(async () => {
    try {
      await savedCallback.current();
    } finally {
      setLastUpdated(new Date());
    }
  }, []);

  const refresh = useCallback(() => {
    run();
  }, [run]);

  useEffect(() => {
    if (!enabled) return undefined;

    const stop = () => {
      if (timerRef.current !== null) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };

    const start = () => {
      stop();
      timerRef.current = setInterval(run, intervalMs);
    };

    const handleVisibility = () => {
      if (document.hidden) {
        stop();
        setIsPaused(true);
      } else {
        setIsPaused(false);
        run(); // catch up on whatever was missed while hidden
        start();
      }
    };

    if (immediate) run();

    if (document.hidden) {
      setIsPaused(true);
    } else {
      start();
    }

    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      stop();
    };
  }, [enabled, immediate, intervalMs, run]);

  return { refresh, lastUpdated, isPaused };
}

export default usePolling;
