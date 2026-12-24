import { useState } from "react";

import type { Tool } from "./geometry.ts";
import { ArrowIcon, ChevronDownIcon, ChevronUpIcon, DrawIcon, EraserIcon, HandIcon, LineIcon, LockIcon, LockOpenIcon, NoteIcon, RectangleIcon, SelectIcon, TextIcon } from "./icons.tsx";

/** Toolbar tools with their keys. Shapes the canvas does not model are left out. */
export const TOOLS: { id: Tool; label: string; key: string; digit?: string; Icon: () => React.JSX.Element }[] = [
  { id: "hand", label: "Hand (panning tool)", key: "h", Icon: HandIcon },
  { id: "select", label: "Selection", key: "v", digit: "1", Icon: SelectIcon },
  { id: "box", label: "Rectangle", key: "r", digit: "2", Icon: RectangleIcon },
  { id: "arrow", label: "Arrow", key: "a", digit: "5", Icon: ArrowIcon },
  { id: "line", label: "Line", key: "l", digit: "6", Icon: LineIcon },
  { id: "pen", label: "Draw", key: "p", digit: "7", Icon: DrawIcon },
  { id: "text", label: "Text", key: "t", digit: "8", Icon: TextIcon },
  { id: "note", label: "Sticky note", key: "n", digit: "9", Icon: NoteIcon },
  { id: "eraser", label: "Eraser", key: "e", digit: "0", Icon: EraserIcon },
];

/** The tools, at the bottom center. Folded, only the tool in use is left; the keys work either way. */
export function Toolbar({ tool, locked, onPick, onLock }: { tool: Tool; locked: boolean; onPick: (tool: Tool) => void; onLock: () => void }) {
  const [folded, setFolded] = useState(false);
  if (folded) {
    const current = TOOLS.find((item) => item.id === tool)!;
    return (
      <button type="button" className="cv-island cv-toolbar cv-folded" aria-label="Show tools" title={`Show tools. Now: ${current.label}`} aria-expanded={false} onClick={() => setFolded(false)}>
        <current.Icon />
        <ChevronUpIcon />
      </button>
    );
  }
  return (
    <div className="cv-island cv-toolbar" role="toolbar" aria-label="Tools">
      <button type="button" className="cv-btn" aria-pressed={locked} aria-label="Keep selected tool active after drawing" title="Keep selected tool active after drawing — Q" onClick={onLock}>
        {locked ? <LockIcon /> : <LockOpenIcon />}
      </button>
      <span className="cv-divider" />
      {TOOLS.map(({ id, label, key, digit, Icon }) => (
        <button key={id} type="button" className="cv-btn" aria-pressed={tool === id} aria-label={label} title={`${label} — ${key.toUpperCase()}${digit ? ` or ${digit}` : ""}`} onClick={() => onPick(id)}>
          <Icon />
        </button>
      ))}
      <span className="cv-divider" />
      <button type="button" className="cv-btn" aria-label="Hide tools" title="Hide tools" aria-expanded onClick={() => setFolded(true)}>
        <ChevronDownIcon />
      </button>
    </div>
  );
}
