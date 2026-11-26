import { useEffect, useState, type RefObject } from "react";
import type { ViewportBounds } from "@/lib/layout";

/**
 * Track an element's rendered width and height via `ResizeObserver` so responsive
 * breakpoints respond to actual available workspace width (e.g. when side panels open)
 * rather than only `window.innerWidth`.
 */
export function useElementSize(
  ref: RefObject<HTMLElement | null>,
  watchKey?: unknown
): ViewportBounds {
  const [size, setSize] = useState<ViewportBounds>(() => ({ width: 0, height: 0 }));

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const measure = () => {
      const width = Math.round(el.clientWidth);
      const height = Math.round(el.clientHeight);
      setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };

    measure();

    if (typeof ResizeObserver === "undefined") {
      if (typeof window !== "undefined") {
        window.addEventListener("resize", measure);
        return () => window.removeEventListener("resize", measure);
      }
      return;
    }

    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, watchKey]);

  return size;
}
