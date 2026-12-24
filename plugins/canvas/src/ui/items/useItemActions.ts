import { useEffect, useMemo, useRef } from "react";

import { errorMessage } from "../../errors.ts";
import type { Heard } from "../../protocol.ts";
import { call } from "../client.ts";
import { toast } from "../toast.tsx";
import type { DocumentSession } from "../useDocument.ts";
import type { ItemActions } from "./ItemLayer.tsx";

/** A chart or a diagram grows in steps, so heights wait for a quiet moment and go together. */
const SETTLE_MS = 150;

const HEARD: Record<Heard, string> = {
  sent: "Sent to the agent",
  pasted: "Pasted into the thread. Press Enter there to send it.",
  missed: "The agent can't take messages now",
};
const KEPT = "Saved on the canvas. The agent can't take messages now, and reads it there next time.";

/** What goes from the canvas to the agent, a note, an answer or a press, and the heights the page measures. */
export function useItemActions(session: DocumentSession): ItemActions {
  const { answer, measure } = session;
  const name = session.doc?.name ?? null;
  const heights = useRef(new Map<string, number>());
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Ids mean something only on their own canvas.
  useEffect(() => {
    const waiting = heights.current;
    return () => {
      clearTimeout(timer.current);
      waiting.clear();
    };
  }, [name]);
  return useMemo(
    () => ({
      async answer(id, given) {
        const heard = await answer(id, given);
        if (heard === null) return false;
        toast.info(heard === "missed" ? KEPT : HEARD[heard]);
        return true;
      },
      noted(id) {
        if (name === null) return;
        call({ call: "note", name, element: id }).then(
          ({ heard }) => toast.info(heard === "missed" ? KEPT : HEARD[heard]),
          (cause) => toast.error("Couldn't tell the agent", errorMessage(cause)),
        );
      },
      press(id, press) {
        if (name === null) return;
        call({ call: "press", name, element: id, ...press }).then(
          ({ heard }) => (heard === "missed" ? toast.error(HEARD.missed, "Try again when its reply is done.") : toast.info(HEARD[heard])),
          (cause) => toast.error("Couldn't tell the agent", errorMessage(cause)),
        );
      },
      measured(id, h) {
        heights.current.set(id, h);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          const sizes = [...heights.current].map(([key, height]) => ({ id: key, h: height }));
          heights.current.clear();
          if (sizes.length > 0) measure(sizes);
        }, SETTLE_MS);
      },
    }),
    [answer, measure, name],
  );
}
