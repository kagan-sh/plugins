import { memo, useEffect, useRef } from "react";

import type { Item } from "../../blocks.ts";
import type { Given } from "../../cards.ts";
import { COLOR_CSS, type Theme } from "../../constants.ts";
import type { View } from "../geometry.ts";
import { CardBody } from "./CardBody.tsx";
import type { Press } from "./render/mount.ts";
import { VisualBody } from "./VisualBody.tsx";

export type ItemActions = {
  answer(id: string, given: Given): Promise<boolean>;
  /** Tells the thread beside the canvas about the person's new words on a note. */
  noted(id: string): void;
  press(id: string, press: Press): void;
  measured(id: string, h: number): void;
};

/** Controls a person uses inside a card or a visual. A press anywhere else on it selects or drags it. */
const CONTROLS = "a, button, input, select, textarea, label, summary, [data-action], [data-toggle]";
export const isControl = (event: Event) => event.composedPath().some((node) => node instanceof Element && node.matches(CONTROLS) && node.closest(".cv-toolbar") === null);

type ItemProps = { item: Item; theme: Theme; selected: boolean; faded: boolean; usable: boolean; settled: boolean; actions: ItemActions };

const ItemView = memo(function ItemView({ item, theme, selected, faded, usable, settled, actions }: ItemProps) {
  const box = useRef<HTMLDivElement>(null);
  const fits = item.fit === true;
  // The canvas must know how tall the content is, to place things under it. A drag in progress reports nothing.
  useEffect(() => {
    const el = box.current;
    if (!fits || !settled || el === null) return;
    const report = () => {
      const h = el.offsetHeight;
      if (h > 0 && Math.abs(h - item.h) >= 2) actions.measured(item.id, h);
    };
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, [actions, fits, settled, item.id, item.h, item.w]);
  const framed = item.type === "card" || Boolean(item.title);
  return (
    <div
      ref={box}
      data-id={item.id}
      className={["cv-item", framed && "cv-framed", usable && "cv-usable"].filter(Boolean).join(" ")}
      style={{
        left: item.x,
        top: item.y,
        width: item.w,
        height: fits ? undefined : item.h,
        opacity: faded ? 0.3 : 1,
        borderColor: framed && item.color && item.color !== "default" ? COLOR_CSS[theme][item.color] : undefined,
      }}
    >
      {item.title ? <div className="cv-item-title">{item.title}</div> : null}
      <div className="cv-item-body" data-scrolls={!fits && selected ? "" : undefined}>
        {item.type === "card" ? (
          <CardBody card={item.card} theme={theme} onAnswer={(given) => actions.answer(item.id, given)} />
        ) : (
          <VisualBody html={item.html} css={item.css} theme={theme} onPress={(press) => actions.press(item.id, press)} />
        )}
      </div>
    </div>
  );
});

/** Cards and visuals as HTML, under the ink and moved by the same view. */
export function ItemLayer({ items, view, theme, selection, erasing, usable, settled, actions }: {
  items: Item[];
  view: View;
  theme: Theme;
  selection: string[];
  erasing: string[];
  /** Whether a press reaches the controls inside: only while no drawing tool is picked. */
  usable: boolean;
  settled: boolean;
  actions: ItemActions;
}) {
  return (
    <div className="cv-items" style={{ transform: `scale(${view.scale}) translate(${-view.x}px, ${-view.y}px)` }}>
      {items.map((item) => (
        <ItemView
          key={item.id}
          item={item}
          theme={theme}
          selected={selection.includes(item.id)}
          faded={erasing.includes(item.id)}
          usable={usable}
          settled={settled}
          actions={actions}
        />
      ))}
    </div>
  );
}
