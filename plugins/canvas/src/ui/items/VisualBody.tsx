import { useLayoutEffect, useRef } from "react";

import type { Theme } from "../../constants.ts";
import { errorMessage } from "../../errors.ts";
import { toast } from "../toast.tsx";
import type { Press } from "./render/mount.ts";

/** Loads the renderer with the first visual, so a plain drawing never pays for it. */
const renderer = () => import("./render/mount.ts");

/** An agent's HTML in its own shadow root. */
export function VisualBody({ html, css, theme, onPress }: { html: string; css?: string; theme: Theme; onPress?: (press: Press) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const press = useRef(onPress);
  press.current = onPress;
  // A theme change draws it again: charts, code and diagrams bake their colors in.
  useLayoutEffect(() => {
    let live = true;
    let unmount: (() => void) | undefined;
    renderer().then(
      ({ mountVisual }) => {
        const el = host.current;
        if (!live || el === null) return;
        unmount = mountVisual(el.shadowRoot ?? el.attachShadow({ mode: "open" }), { html, css }, theme, (made) => press.current?.(made));
      },
      (cause) => toast.error("Couldn't draw the visual", errorMessage(cause)),
    );
    return () => {
      live = false;
      unmount?.();
    };
  }, [html, css, theme]);
  return <div ref={host} />;
}
