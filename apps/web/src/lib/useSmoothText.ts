import { useEffect, useRef, useState } from "react";

/**
 * While a reply streams, reveal text at a steady pace instead of in network-sized bursts.
 * Speeds up when it falls behind so it never lags far behind the real text.
 */
export function useSmoothText(target: string, streaming: boolean): string {
  const [shown, setShown] = useState(target);
  const shownRef = useRef(target.length);
  const targetRef = useRef(target);
  targetRef.current = target;

  useEffect(() => {
    if (!streaming || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      shownRef.current = target.length;
      setShown(target);
      return;
    }
    let raf = 0;
    let lastFrame = performance.now();
    let lastPaint = 0;
    const tick = (t: number) => {
      const dt = t - lastFrame;
      lastFrame = t;
      const full = targetRef.current;
      if (shownRef.current > full.length) shownRef.current = full.length;
      const behind = full.length - shownRef.current;
      if (behind > 0) {
        // ~90 chars/s baseline, catching up faster when far behind.
        const rate = 90 + behind * 4;
        shownRef.current = Math.min(full.length, shownRef.current + Math.max(1, Math.round((rate * dt) / 1000)));
        // Repaint at most ~30 times per second: markdown parsing is not free.
        if (t - lastPaint > 33 || shownRef.current === full.length) {
          lastPaint = t;
          setShown(full.slice(0, shownRef.current));
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [streaming]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!streaming) {
      shownRef.current = target.length;
      setShown(target);
    }
  }, [target, streaming]);

  return streaming ? shown : target;
}
