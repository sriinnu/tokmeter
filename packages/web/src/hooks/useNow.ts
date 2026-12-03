import { useEffect, useState } from "react";
import { localDateKey } from "../lib/dates.js";

/**
 * Current time, re-rendering the caller every `intervalMs`. Pauses while the
 * document is hidden and refreshes immediately when it becomes visible again.
 * Keep it local to small components.
 */
export function useNow(intervalMs: number, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    let timer: number | undefined;
    const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

    const start = () => {
      if (timer !== undefined || isHidden()) return;
      timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    };
    const stop = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    const onVisibilityChange = () => {
      if (isHidden()) {
        stop();
      } else {
        setNow(Date.now());
        start();
      }
    };

    start();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      stop();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [intervalMs, enabled]);
  return now;
}

/** Local calendar date key (YYYY-MM-DD) that updates automatically across midnight. */
export function useLocalDateKey(): string {
  const now = useNow(60_000);
  return localDateKey(now);
}
