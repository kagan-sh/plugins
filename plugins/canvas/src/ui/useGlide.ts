import { useCallback, useEffect, useRef, type RefObject } from "react";

import type { View } from "./geometry.ts";

const GLIDE_MS = 350;

type Size = { w: number; h: number };

/** The view part of the way from one to another. The middle of the screen moves straight, and the zoom changes evenly. */
export function between(from: View, to: View, t: number, size: Size): View {
  if (t >= 1) return to;
  const scale = from.scale * (to.scale / from.scale) ** t;
  const middle = (start: number, end: number, length: number) => {
    const a = start + length / 2 / from.scale;
    const b = end + length / 2 / to.scale;
    return a + (b - a) * t - length / 2 / scale;
  };
  return { scale, x: middle(from.x, to.x, size.w), y: middle(from.y, to.y, size.h) };
}

/**
 * Moves the view smoothly, so the person sees where they go. Their own hand on the canvas stops it.
 * The target is asked for on every frame, because the panel can change size on the way.
 */
export function useGlide(
  view: RefObject<View>,
  size: RefObject<Size>,
  setView: (view: View) => void,
): { glide: (target: (size: Size) => View) => void; heading: RefObject<View | null> } {
  const frame = useRef(0);
  /** Where a running glide ends, or null at rest. */
  const heading = useRef<View | null>(null);
  useEffect(() => {
    const stop = () => {
      cancelAnimationFrame(frame.current);
      heading.current = null;
    };
    const hand = ["pointerdown", "wheel", "gesturestart", "keydown"];
    for (const event of hand) window.addEventListener(event, stop, { capture: true, passive: true });
    return () => {
      stop();
      for (const event of hand) window.removeEventListener(event, stop, { capture: true });
    };
  }, []);
  const glide = useCallback(
    (target: (size: Size) => View) => {
      cancelAnimationFrame(frame.current);
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return setView(target(size.current));
      heading.current = target(size.current);
      const from = view.current;
      const start = performance.now();
      const move = (now: number) => {
        const t = Math.min(1, Math.max(0, (now - start) / GLIDE_MS));
        setView(between(from, target(size.current), 1 - (1 - t) ** 3, size.current));
        if (t < 1) frame.current = requestAnimationFrame(move);
        else heading.current = null;
      };
      frame.current = requestAnimationFrame(move);
    },
    [view, size, setView],
  );
  return { glide, heading };
}
