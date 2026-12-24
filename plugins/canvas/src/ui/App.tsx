import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { moveRoots, withMarks } from "../attach.ts";
import { isBlock, isItem, type Ink, type Item } from "../blocks.ts";
import { isOpen } from "../cards.ts";
import type { Doc, Element, NoteElement } from "../model.ts";
import type { Look } from "../protocol.ts";
import { arrowLabelRect, arrowPoints, contentBounds, elementBounds } from "../diagram.ts";
import { clipCenter, copyElements, decodeClip, encodeClip, pasteOps } from "../clip.ts";
import { boxHeightForLabel, type Point } from "../layout.ts";
import {
  COLORS,
  COLOR_CSS,
  DEFAULT_VIEW_HEIGHT,
  DEFAULT_VIEW_WIDTH,
  LABEL_FONT,
  LINE_H,
  NOTE_H,
  NOTE_W,
  type Color,
} from "../constants.ts";
import { seedOf, sketchArrow, sketchBox, sketchFreehand } from "./sketch.ts";
import { COARSE_NARROW, fitView, NARROW_CANVAS, pinchView, type PinchStart, type ScreenPoint } from "./gesture.ts";
import { itemFrame, standaloneSvg } from "../export.ts";
import {
  CheckIcon,
  DuplicateIcon,
  FitIcon,
  HeadsIcon,
  MenuIcon,
  RedoIcon,
  TrashIcon,
  UndoIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "./icons.tsx";
import {
  HANDLES,
  HANDLE_CURSOR,
  HEADS,
  boxAt,
  clampScale,
  constrained,
  deleteOps,
  hintFor,
  inside,
  isEditable,
  normalized,
  previewed,
  resized,
  union,
  type Drag,
  type Editing,
  type Handle,
  type Heads,
  type Tool,
  type View,
} from "./geometry.ts";
import { Shape, Strokes, TextEditor } from "./shapes.tsx";
import { isControl, ItemLayer } from "./items/ItemLayer.tsx";
import { useItemActions } from "./items/useItemActions.ts";
import { StoryBar } from "./StoryBar.tsx";
import { Toolbar, TOOLS } from "./Toolbar.tsx";
import { useDocument } from "./useDocument.ts";
import { useGlide } from "./useGlide.ts";
import { toast, Toasts } from "./toast.tsx";
import { errorMessage } from "../errors.ts";
import { intersects } from "../route.ts";
import { embeddedFontCss, pngFromSvg, TooLarge, uploadPng } from "./png.ts";
import { canCopyImage, modKey } from "./platform.ts";
import { useCoarsePointer, useTheme } from "./theme.ts";

/** Quick picks; the rest of the palette opens from the current-color swatch. */
const TOP_PICKS: Color[] = ["default", "red", "green", "blue", "yellow"];
const DUPLICATE_OFFSET = 10;
/** The space around the style panel; `.cv-style` keeps the same space on its left. */
const PANEL_GAP = 12;
const ERASER_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="5" fill="white" stroke="black" stroke-width="1"/></svg>',
)}") 10 10, crosshair`;

type StoryStep = Item & { step: number };

/** Module scope, so a copy survives switching canvases in the same page. */
let clipboard: Element[] | null = null;

/** The element a key or a paste goes to, also when it sits inside a visual's shadow root. */
const targetOf = (event: Event) => event.composedPath()[0] as HTMLElement | undefined;
const isField = (event: Event) => /^(INPUT|TEXTAREA|SELECT)$/.test(targetOf(event)?.tagName ?? "");

const newNote = (at: Point, text: string, color: Color): NoteElement => ({
  type: "note",
  id: "preview",
  ...at,
  w: NOTE_W,
  h: Math.max(NOTE_H, boxHeightForLabel(NOTE_W, text)),
  text,
  color,
});


function Canvas() {
  const theme = useTheme();
  const coarse = useCoarsePointer();
  // kagan puts a PNG on the clipboard on macOS and Windows only, so the row says so where it cannot.
  const agent = globalThis.navigator?.userAgent ?? "";
  const imageCopy = canCopyImage(agent);
  const [tool, setTool] = useState<Tool>("select");
  const [locked, setLocked] = useState(false);
  const [color, setColor] = useState<Color>("default");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [hoverBox, setHoverBox] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [newName, setNewName] = useState<string | null>(null);
  const [deleteName, setDeleteName] = useState<string | null>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const styleRef = useRef<HTMLDivElement>(null);
  const [panelLow, setPanelLow] = useState(false);
  const [docks, setDocks] = useState({ top: 100, bottom: 150 });
  useLayoutEffect(() => {
    const measure = () =>
      setDocks({ top: (topRef.current?.getBoundingClientRect().height ?? 0) + 24, bottom: (dockRef.current?.getBoundingClientRect().height ?? 0) + 12 });
    const observer = new ResizeObserver(measure);
    if (topRef.current) observer.observe(topRef.current);
    if (dockRef.current) observer.observe(dockRef.current);
    measure();
    return () => observer.disconnect();
  }, []);
  const [editing, setEditing] = useState<Editing | null>(null);
  const editingRef = useRef<Editing | null>(null);
  editingRef.current = editing;
  const [view, setView] = useState<View>({ x: -DEFAULT_VIEW_WIDTH / 2, y: -DEFAULT_VIEW_HEIGHT / 2, scale: 1 });
  const [size, setSize] = useState({ w: DEFAULT_VIEW_WIDTH, h: DEFAULT_VIEW_HEIGHT });
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const [measured, setMeasured] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);
  // Holds the HTML items and, over them, the ink. Every pointer event of the drawing arrives here.
  const surfaceRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const fittedRef = useRef<string | null>(null);
  // A pan or zoom is the person's own framing. Until then, a resize refits.
  const userMoved = useRef(false);
  const spaceRef = useRef(false);
  const pointerRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const { glide, heading } = useGlide(viewRef, sizeRef, setView);
  // Where an agent asked the person to look, until that canvas is on screen.
  const [look, setLook] = useState<Look | null>(null);
  // The step of the story the person is at.
  const [stepId, setStepId] = useState<string | null>(null);
  // Fingers on the canvas. A second finger abandons the stroke and pans or pinches instead.
  const pointersRef = useRef(new Map<number, ScreenPoint>());
  const pinchRef = useRef<PinchStart | null>(null);
  const suppressRef = useRef(false);

  // Hold space to drag the canvas around, as every drawing tool does.
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code === "Space" && !isField(event) && targetOf(event)?.tagName !== "BUTTON") spaceRef.current = true;
    };
    const up = (event: KeyboardEvent) => {
      if (event.code === "Space") spaceRef.current = false;
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, []);

  // The viewBox tracks the element's own pixel size, so nothing is letterboxed.
  useEffect(() => {
    const frame = frameRef.current;
    if (frame === null) return;
    const observer = new ResizeObserver(([entry]) => {
      const rect = entry?.contentRect;
      if (rect === undefined || rect.width === 0 || rect.height === 0) return;
      setSize({ w: rect.width, h: rect.height });
      setMeasured(true);
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  // The document session owns loading, optimistic edits, and undo. These callbacks keep the
  // editor's own concerns (selection, framing) in the editor.
  const docNameRef = useRef<string | null>(null);
  const commitRef = useRef<() => void>(() => undefined);
  const beforeLoad = useCallback(() => {
    commitRef.current();
    setSelectedIds((ids) => (ids.length === 0 ? ids : []));
    setEditing(null);
    setStepId(null);
    setDrag(null);
    setHoverBox(null);
  }, []);
  const beforeApply = useCallback(() => {
    if (docNameRef.current !== null && fittedRef.current === docNameRef.current) userMoved.current = true;
  }, []);
  const reveal = useCallback((before: Doc, after: Doc) => {
    const was = new Map(before.elements.map((element) => [element.id, JSON.stringify(element)]));
    const changed = after.elements.filter((element) => was.get(element.id) !== JSON.stringify(element));
    const bounds = contentBounds({ ...after, elements: changed });
    if (bounds === null) return;
    const { x, y, scale } = viewRef.current;
    if (inside(bounds, { x, y, w: sizeRef.current.w / scale, h: sizeRef.current.h / scale })) return;
    glide((now) =>
      bounds.w <= now.w / scale && bounds.h <= now.h / scale ? { scale, x: bounds.x + bounds.w / 2 - now.w / scale / 2, y: bounds.y + bounds.h / 2 - now.h / scale / 2 } : fitView(bounds, now.w, now.h),
    );
  }, [glide]);
  const session = useDocument({ beforeLoad, beforeApply, reveal, look: setLook });
  const { doc, names, error, load } = session;
  const wasDeleting = useRef(false);
  docNameRef.current = doc?.name ?? null;
  const pick = session.pick;
  const apply = session.apply;
  const itemActions = useItemActions(session);
  const step = session.step;

  const elements = useMemo(() => doc?.elements ?? [], [doc]);
  // Another writer may delete what is selected here, so the selection is whatever still exists.
  const selected = useMemo(() => elements.filter((e) => selectedIds.includes(e.id)), [elements, selectedIds]);
  const selection = selected.map((e) => e.id);
  const story = useMemo(() => elements.filter((e): e is StoryStep => isItem(e) && e.step !== undefined).sort((a, b) => a.step - b.step), [elements]);
  const storyAt = story.findIndex((e) => e.id === stepId);

  // A PNG of the whole drawing on the clipboard, for a pull request, an issue, or chat outside kagan.
  const copyImage = useCallback(async () => {
    setMenuOpen(false);
    const svg = svgRef.current;
    const frame = frameRef.current;
    const bounds = doc === null ? null : contentBounds(doc);
    const items = elements.filter(isItem);
    if (!svg || !frame || !bounds) return void toast.info("Nothing to copy yet.");
    const clone = svg.cloneNode(true) as SVGSVGElement;
    // Hover and selection outlines are not part of the drawing.
    clone.querySelectorAll('[pointer-events="none"]').forEach((node) => node.remove());
    const style = getComputedStyle(frame);
    try {
      const markup = standaloneSvg(items.map(itemFrame).join("") + clone.innerHTML, bounds, (name) => style.getPropertyValue(name).trim(), style.getPropertyValue("--bg").trim() || "#ffffff", await embeddedFontCss());
      const png = await pngFromSvg(markup);
      await uploadPng(png);
      toast.info("Copied the canvas as an image", items.length > 0 ? "Cards and visuals show as empty frames in it." : undefined);
    } catch (cause) {
      if (cause instanceof TooLarge) toast.error(cause.message);
      else toast.error("Couldn't copy the canvas as an image", errorMessage(cause));
    }
  }, [doc, elements]);
  const narrow = measured && (size.w < NARROW_CANVAS || (coarse && size.w < COARSE_NARROW));
  const touch = narrow && coarse;
  const fit = useCallback(() => {
    userMoved.current = false;
    const all = doc === null ? null : contentBounds(doc);
    glide((now) => fitView(all, now.w, now.h));
  }, [doc, glide]);
  const zoomTo = useCallback(
    (next: (scale: number) => number) => {
      userMoved.current = true;
      setView((current) => {
        const scale = clampScale(next(current.scale));
        return {
          scale,
          x: current.x + size.w / 2 / current.scale - size.w / 2 / scale,
          y: current.y + size.h / 2 / current.scale - size.h / 2 / scale,
        };
      });
    },
    [size.h, size.w],
  );
  // The first measurement is often a frame before the panel settles. Keep fitting until the person pans or zooms.
  useEffect(() => {
    if (!measured || doc === null) return;
    if (fittedRef.current !== doc.name) {
      fittedRef.current = doc.name;
      userMoved.current = false;
    }
    if (userMoved.current) return;
    setView(fitView(contentBounds(doc), size.w, size.h));
  }, [doc, measured, size.h, size.w]);
  // After the fit above, which a canvas that just opened gets first.
  useEffect(() => {
    if (!measured || look === null || doc?.name !== look.name) return;
    userMoved.current = true;
    glide((now) => fitView(look.box, now.w, now.h));
    setLook(null);
  }, [doc, glide, look, measured]);
  // A selection or a tool change grows the bottom bar; that must not re-center a fitted drawing under the person's hand.
  useLayoutEffect(beforeApply, [tool, selectedIds, editing, menuOpen, paletteOpen]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (surface === null) return;
    const zoomAt = (rect: DOMRect, clientX: number, clientY: number, nextScale: (current: number) => number) =>
      setView((current) => {
        const scale = clampScale(nextScale(current.scale));
        const px = clientX - rect.left;
        const py = clientY - rect.top;
        return { scale, x: current.x + px / current.scale - px / scale, y: current.y + py / current.scale - py / scale };
      });
    const onWheel = (event: WheelEvent) => {
      userMoved.current = true;
      const zooming = event.ctrlKey || event.metaKey;
      // A selected card or visual with a fixed height scrolls its own content.
      if (!zooming && (event.target as HTMLElement).closest("[data-scrolls]")) return;
      event.preventDefault();
      const rect = surface.getBoundingClientRect();
      // Pinch gestures arrive as ctrlKey wheels; cmd/ctrl + wheel zooms too.
      if (zooming) {
        zoomAt(rect, event.clientX, event.clientY, (scale) => scale * Math.exp(-event.deltaY / 100));
        return;
      }
      const sideways = event.shiftKey && event.deltaX === 0;
      const dx = sideways ? event.deltaY : event.deltaX;
      const dy = sideways ? 0 : event.deltaY;
      setView((current) => ({ ...current, x: current.x + dx / current.scale, y: current.y + dy / current.scale }));
    };
    // WebKit reports a trackpad pinch as gesture events, not ctrl+wheel.
    let gestureFrom = 1;
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      gestureFrom = viewRef.current.scale;
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      userMoved.current = true;
      const g = event as Event & { scale: number; clientX?: number; clientY?: number };
      const rect = surface.getBoundingClientRect();
      zoomAt(rect, g.clientX ?? rect.left + rect.width / 2, g.clientY ?? rect.top + rect.height / 2, () => gestureFrom * g.scale);
    };
    surface.addEventListener("wheel", onWheel, { passive: false });
    surface.addEventListener("gesturestart", onGestureStart);
    surface.addEventListener("gesturechange", onGestureChange);
    return () => {
      surface.removeEventListener("wheel", onWheel);
      surface.removeEventListener("gesturestart", onGestureStart);
      surface.removeEventListener("gesturechange", onGestureChange);
    };
  }, []);

  const localPoint = (event: { clientX: number; clientY: number }): ScreenPoint | null => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (rect === undefined) return null;
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const trackPointer = (event: { pointerId: number; clientX: number; clientY: number }) => {
    const point = localPoint(event);
    if (point !== null) pointersRef.current.set(event.pointerId, point);
  };
  const beginPinch = () => {
    const points = [...pointersRef.current.values()];
    const a = points[0];
    const b = points[1];
    if (a === undefined || b === undefined) return;
    suppressRef.current = true;
    userMoved.current = true;
    setDrag(null);
    pinchRef.current = { view: viewRef.current, a, b };
  };

  const toWorld = (event: { clientX: number; clientY: number }): Point => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (rect === undefined) return { x: 0, y: 0 };
    return { x: Math.round(view.x + (event.clientX - rect.left) / view.scale), y: Math.round(view.y + (event.clientY - rect.top) / view.scale) };
  };
  // Pointer capture retargets moves to the svg, so the eraser asks what is under the pointer.
  const idAt = (clientX: number, clientY: number): string | undefined =>
    document.elementFromPoint(clientX, clientY)?.closest<HTMLElement | SVGElement>("[data-id]")?.dataset.id;

  const finishTool = () => {
    if (!locked) setTool("select");
  };
  const pickTool = (next: Tool) => {
    setTool(next);
    setMenuOpen(false);
    setPaletteOpen(false);
    if (next !== "select") setSelectedIds([]);
  };

  const startEditing = (element: Element) => {
    if (!isEditable(element)) return;
    setSelectedIds([element.id]);
    setEditing({
      id: element.id,
      at: element.type === "arrow" ? { x: element.x1, y: element.y1 } : { x: 0, y: 0 },
      value: element.type === "text" || element.type === "note" ? element.text : (element.label ?? ""),
    });
  };
  const commitEditing = (value: string) => {
    const current = editingRef.current;
    if (current === null) return;
    editingRef.current = null;
    setEditing(null);
    // The textarea unmounts with focus inside it; without this, shortcuts stop reaching the canvas.
    rootRef.current?.focus({ preventScroll: true });
    const text = value.trim();
    if (current.id === null) {
      if (text === "") return;
      const { x, y } = current.at;
      const made = current.draft === undefined ? ({ type: "text", x, y: y + LABEL_FONT, text, color } as const) : ({ type: "note", x, y, text, color } as const);
      void apply([{ op: "add", element: made }]).then((ids) => {
        if (ids === null) return;
        setSelectedIds(ids);
        finishTool();
        if (made.type === "note") itemActions.noted(ids[0]!);
      });
      return;
    }
    finishTool();
    const element = elements.find((e) => e.id === current.id);
    if (element === undefined) return;
    if (element.type === "text" || element.type === "note") {
      if (text === "") void apply([{ op: "delete", id: element.id }]);
      else if (text !== element.text)
        void apply([{ op: "update", id: element.id, patch: { text } }]).then((ids) => {
          if (ids !== null && element.type === "note") itemActions.noted(element.id);
        });
    } else if (element.type === "box") {
      // A box grows to hold its label instead of clipping it.
      const h = Math.max(element.h, boxHeightForLabel(element.w, text));
      const relabel = text !== (element.label ?? "");
      if (relabel || h !== element.h)
        void apply([{ op: "update", id: element.id, patch: { ...(relabel ? { label: text } : {}), ...(h === element.h ? {} : { h }) } }]);
    } else if (element.type === "arrow" && text !== (element.label ?? "")) {
      void apply([{ op: "update", id: element.id, patch: { label: text } }]);
    }
  };

  // Words still being typed save through the same path as clicking away from the editor.
  commitRef.current = () => {
    const current = editingRef.current;
    if (current !== null) commitEditing(current.value);
  };

  const onDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (doc === null) return;
    // A control inside a card or a visual keeps its press; the card is selected, never dragged by it.
    if (tool === "select" && !spaceRef.current && event.button === 0 && isControl(event.nativeEvent)) {
      const used = idAt(event.clientX, event.clientY);
      if (used !== undefined) setSelectedIds([used]);
      return;
    }
    beforeApply();
    setMenuOpen(false);
    setPaletteOpen(false);
    rootRef.current?.focus({ preventScroll: true });
    const pan = event.button === 1 || spaceRef.current || tool === "hand";
    if (!pan && event.button !== 0) return;
    trackPointer(event);
    // Without capture, a release over the toolbar or outside the page never reaches
    // the svg, and the drag outlives the button.
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A pointer the browser already released; dragging still works without capture.
    }
    if (pointersRef.current.size >= 2) {
      beginPinch();
      return;
    }
    // The other finger of a pinch is still down. Wait until both are up before drawing again.
    if (suppressRef.current) return;
    if (pan) {
      event.preventDefault();
      userMoved.current = true;
      setDrag({ kind: "pan", from: { clientX: event.clientX, clientY: event.clientY }, view });
      return;
    }
    const p = toWorld(event);
    const hitTarget = event.target as HTMLElement | SVGElement;
    const handle = hitTarget.closest<SVGElement>("[data-handle]")?.dataset.handle as Handle | undefined;
    const hit = hitTarget.closest<SVGElement>("[data-id]")?.dataset.id;
    if (tool === "select") {
      const only = selected.length === 1 ? selected[0] : undefined;
      if (handle !== undefined && only !== undefined && isBlock(only)) {
        setDrag({ kind: "resize", id: only.id, handle, start: p, current: p, origin: { x: only.x, y: only.y, w: only.w, h: only.h } });
        return;
      }
      if (hit !== undefined) {
        const picked = selection.includes(hit);
        const next = event.shiftKey ? (picked ? selection.filter((id) => id !== hit) : [...selection, hit]) : picked ? selection : [hit];
        setSelectedIds(next);
        if (next.includes(hit)) setDrag({ kind: "move", ids: withMarks(next, elements), start: p, current: p });
        return;
      }
      if (!event.shiftKey) setSelectedIds([]);
      setDrag({ kind: "marquee", start: p, current: p, base: event.shiftKey ? selection : [] });
      return;
    }
    if (tool === "eraser") {
      setDrag({ kind: "erase", ids: hit === undefined ? [] : [hit] });
      return;
    }
    if (tool === "text") {
      event.preventDefault();
      // A click while editing only finishes the open text (its blur commits it).
      if (editing !== null) return;
      // Text clicked onto a box or an arrow becomes its label.
      const labelled = elements.find((e) => e.id === hit && isEditable(e));
      if (labelled !== undefined) startEditing(labelled);
      else setEditing({ id: null, at: { x: p.x, y: p.y - LINE_H / 2 }, value: "" });
      return;
    }
    if (tool === "note") {
      event.preventDefault();
      if (editing === null) setEditing({ id: null, at: p, value: "", draft: newNote(p, "", color) });
      return;
    }
    if (tool === "pen") setDrag({ kind: "stroke", points: [[p.x, p.y]] });
    else setDrag({ kind: "shape", start: p, current: p });
  };

  /** Where the shape being drawn ends, and the box an arrow end would attach to. An arrow
   * over a box attaches to it, and snapping would pull the end off the box, so Shift only
   * snaps a free end. */
  const shapeEnd = (start: Point, p: Point, shift: boolean): { at: Point; hover: string | null } => {
    const linking = tool === "arrow" || tool === "line";
    const over = linking ? boxAt(elements, p) : undefined;
    return { at: shift && over === undefined ? constrained(tool, start, p) : p, hover: over ?? null };
  };

  const onMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointerRef.current = { clientX: event.clientX, clientY: event.clientY };
    if (pointersRef.current.has(event.pointerId)) trackPointer(event);
    const pinch = pinchRef.current;
    if (pinch !== null && pointersRef.current.size >= 2) {
      const points = [...pointersRef.current.values()];
      const a = points[0];
      const b = points[1];
      if (a !== undefined && b !== undefined) setView(pinchView(pinch, a, b));
      return;
    }
    if (suppressRef.current || drag === null) return;
    if (drag.kind === "pan") {
      setView({
        ...drag.view,
        x: drag.view.x - (event.clientX - drag.from.clientX) / drag.view.scale,
        y: drag.view.y - (event.clientY - drag.from.clientY) / drag.view.scale,
      });
      return;
    }
    if (drag.kind === "erase") {
      const id = idAt(event.clientX, event.clientY);
      if (id !== undefined && !drag.ids.includes(id)) setDrag({ kind: "erase", ids: [...drag.ids, id] });
      return;
    }
    const p = toWorld(event);
    switch (drag.kind) {
      case "stroke": {
        const last = drag.points[drag.points.length - 1]!;
        if (Math.abs(last[0] - p.x) + Math.abs(last[1] - p.y) >= 2) setDrag({ kind: "stroke", points: [...drag.points, [p.x, p.y]] });
        return;
      }
      case "marquee": {
        // Selects what the marquee fully covers, as it grows.
        const area = normalized(drag.start, p);
        const caught = elements.filter((e) => inside(elementBounds(e, elements), area)).map((e) => e.id);
        setSelectedIds([...new Set([...drag.base, ...caught])]);
        setDrag({ ...drag, current: p });
        return;
      }
      case "shape": {
        const next = shapeEnd(drag.start, p, event.shiftKey);
        setHoverBox(next.hover);
        setDrag({ ...drag, current: next.at });
        return;
      }
      default:
        setDrag({ ...drag, current: p });
    }
  };
  // The shape reshapes on Shift down and up too, not only when the pointer moves.
  useEffect(() => {
    if (drag?.kind !== "shape") return;
    const onShift = (event: KeyboardEvent) => {
      if (event.key !== "Shift" || pointerRef.current === null) return;
      const p = toWorld(pointerRef.current);
      const next = shapeEnd(drag.start, p, event.type === "keydown");
      setHoverBox(next.hover);
      setDrag({ ...drag, current: next.at });
    };
    window.addEventListener("keydown", onShift);
    window.addEventListener("keyup", onShift);
    return () => {
      window.removeEventListener("keydown", onShift);
      window.removeEventListener("keyup", onShift);
    };
  });

  const releasePointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId);
    if (pinchRef.current !== null && pointersRef.current.size < 2) pinchRef.current = null;
    if (suppressRef.current || event.type === "pointercancel") {
      if (pointersRef.current.size === 0) suppressRef.current = false;
      setHoverBox(null);
      setDrag(null);
      return;
    }
    onUp();
  };

  const onUp = () => {
    setHoverBox(null);
    if (drag === null || doc === null) return;
    setDrag(null);
    switch (drag.kind) {
      case "pan":
      case "marquee":
        return;
      case "erase":
        void apply(deleteOps(drag.ids, elements));
        return;
      case "move": {
        const dx = drag.current.x - drag.start.x;
        const dy = drag.current.y - drag.start.y;
        if (dx === 0 && dy === 0) return;
        void apply(moveRoots(drag.ids, elements).map((id) => ({ op: "move", id, dx, dy })));
        return;
      }
      case "resize": {
        const next = resized(drag.origin, drag.handle, drag.current.x - drag.start.x, drag.current.y - drag.start.y);
        const element = elements.find((e) => e.id === drag.id);
        // Wider or narrower, a card still fits its content. Only a new height fixes it.
        const fits = element !== undefined && isItem(element) && element.fit === true && (drag.handle === "e" || drag.handle === "w");
        void apply([{ op: "update", id: drag.id, patch: fits ? { x: next.x, w: next.w } : next }]);
        return;
      }
      case "stroke":
        if (drag.points.length >= 2) void apply([{ op: "add", element: { type: "path", points: drag.points, color } }]);
        return;
      case "shape": {
        const { start, current } = drag;
        if (tool === "box") {
          const rect = normalized(start, current);
          if (rect.w < 4 || rect.h < 4) return;
          void apply([{ op: "add", element: { type: "box", ...rect, color } }]).then((ids) => {
            if (ids === null) return;
            setSelectedIds(ids);
            finishTool();
          });
        } else if (tool === "arrow" || tool === "line") {
          if (Math.abs(current.x - start.x) + Math.abs(current.y - start.y) < 8) return;
          const from = boxAt(elements, start);
          const to = boxAt(elements, current);
          // Undefined is not a JSON value, so an unattached end omits the key.
          const attachment = from !== undefined && to !== undefined && from !== to ? { from, to } : {};
          void apply([
            {
              op: "add",
              element: { type: "arrow", x1: start.x, y1: start.y, x2: current.x, y2: current.y, heads: tool === "line" ? "none" : "end", color, ...attachment },
            },
          ]).then((ids) => {
            if (ids === null) return;
            setSelectedIds(ids);
            finishTool();
          });
        }
      }
    }
  };

  const onDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (tool !== "select" || isControl(event.nativeEvent)) return;
    // The first click captured the pointer, so the event targets the svg, not the shape under it.
    const id = idAt(event.clientX, event.clientY);
    const element = elements.find((e) => e.id === id);
    if (element !== undefined) startEditing(element);
    else {
      const p = toWorld(event);
      setEditing({ id: null, at: { x: p.x, y: p.y - LINE_H / 2 }, value: "" });
    }
  };

  const recolor = (next: Color) => {
    setColor(next);
    if (selected.length > 0) void apply(selected.map((e) => ({ op: "update", id: e.id, patch: { color: next } })));
  };
  const setHeads = (heads: Heads) => void apply(selected.filter((e) => e.type === "arrow").map((e) => ({ op: "update", id: e.id, patch: { heads } })));
  const removeSelected = () => {
    void apply(deleteOps(selection, elements));
    setSelectedIds([]);
  };
  const pasteClip = (clip: Element[], dx: number, dy: number) =>
    void apply(pasteOps(clip, Math.round(dx), Math.round(dy))).then((ids) => {
      if (ids !== null && ids.length > 0) {
        setTool("select");
        setSelectedIds(ids);
      }
    });
  const duplicateSelected = () => pasteClip(copyElements(selection, elements), DUPLICATE_OFFSET, DUPLICATE_OFFSET);
  /** Pastes centered on the pointer, or on the middle of the view when it is elsewhere. */
  const pasteTarget = (): Point =>
    pointerRef.current === null ? { x: view.x + size.w / 2 / view.scale, y: view.y + size.h / 2 / view.scale } : toWorld(pointerRef.current);
  const pasteHere = (clip: Element[]) => {
    const center = clipCenter(clip);
    const at = pasteTarget();
    pasteClip(clip, at.x - center.x, at.y - center.y);
  };
  const copySelection = (): boolean => {
    if (selected.length === 0) return false;
    clipboard = copyElements(selection, elements);
    return true;
  };
  /** Our own copy, any other text as a text element, or the kept copy when the clipboard is empty. */
  const pasteText = (text: string) => {
    const clip = decodeClip(text);
    if (clip !== null) pasteHere(clip);
    else if (text.trim() !== "") {
      const at = pasteTarget();
      void apply([{ op: "add", element: { type: "text", x: Math.round(at.x), y: Math.round(at.y), text: text.trim().slice(0, 500), color } }]).then((ids) => {
        if (ids !== null) setSelectedIds(ids);
      });
    } else if (clipboard !== null) pasteHere(clipboard);
  };
  // Cmd+C, X, and V arrive as these events, from the keyboard and the Edit menu alike: one path per
  // press, and the clipboard needs no permission.
  const menuHasFocus = () => menuRef.current?.contains(document.activeElement) === true;
  const onCopy = (event: ClipboardEvent, cut: boolean) => {
    if (isField(event) || deleteName !== null || menuHasFocus() || !copySelection() || clipboard === null) return;
    event.preventDefault();
    event.clipboardData?.setData("text/plain", encodeClip(clipboard));
    if (cut) removeSelected();
  };
  const onPaste = (event: ClipboardEvent) => {
    if (isField(event) || deleteName !== null || menuHasFocus()) return;
    event.preventDefault();
    pasteText(event.clipboardData?.getData("text/plain") ?? "");
  };
  const nudge = (dx: number, dy: number) => void apply(moveRoots(selection, elements).map((id) => ({ op: "move", id, dx, dy })));

  const closeMenu = (restoreFocus: boolean) => {
    setMenuOpen(false);
    setNewName(null);
    if (restoreFocus) menuButtonRef.current?.focus({ preventScroll: true });
  };
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if ((event.target as HTMLElement).tagName === "INPUT") return;
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    let next: number | null = null;
    if (event.key === "ArrowDown") next = at < 0 ? 0 : (at + 1) % items.length;
    else if (event.key === "ArrowUp") next = at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    if (next !== null) {
      event.preventDefault();
      event.stopPropagation();
      items[next]?.focus();
    }
  };
  const clear = () => {
    setMenuOpen(false);
    setSelectedIds([]);
    void apply([{ op: "clear" }]);
  };
  const removeDiagram = () => {
    if (!deleteName) return;
    session.remove(deleteName).then(
      () => setDeleteName(null),
      (cause) => toast.error("Couldn't delete the canvas", errorMessage(cause)),
    );
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (isField(event) || deleteName !== null) return;
    // While focus is in the menu the keys belong to it, not to the drawing behind it.
    if (menuHasFocus()) return;
    const key = event.key.toLowerCase();
    const mod = event.metaKey || event.ctrlKey;
    // A focused button keeps Enter and Space for itself.
    if (targetOf(event)?.tagName === "BUTTON" && (event.key === "Enter" || event.code === "Space")) return;
    const handled = () => event.preventDefault();
    if (mod && key === "z" && !event.shiftKey) {
      handled();
      step("undo");
    } else if ((mod && key === "z" && event.shiftKey) || (event.ctrlKey && !event.metaKey && key === "y")) {
      handled();
      step("redo");
    } else if (mod && (key === "=" || key === "+")) {
      handled();
      zoomTo((v) => v * 1.1);
    } else if (mod && key === "-") {
      handled();
      zoomTo((v) => v / 1.1);
    } else if (mod && key === "0") {
      handled();
      zoomTo(() => 1);
    } else if (event.shiftKey && event.code === "Digit1") {
      handled();
      fit();
    } else if (mod && key === "a") {
      handled();
      setTool("select");
      setSelectedIds(elements.map((e) => e.id));
    } else if (mod && !event.shiftKey && key === "d") {
      handled();
      if (selected.length > 0) duplicateSelected();
    } else if ((event.key === "Backspace" || event.key === "Delete") && selected.length > 0) {
      handled();
      removeSelected();
    } else if (event.key === "Enter" && selected.length === 1) {
      handled();
      startEditing(selected[0]!);
    } else if (event.key.startsWith("Arrow") && selected.length > 0) {
      handled();
      const amount = event.shiftKey ? 5 : 1;
      if (event.key === "ArrowLeft") nudge(-amount, 0);
      else if (event.key === "ArrowRight") nudge(amount, 0);
      else if (event.key === "ArrowUp") nudge(0, -amount);
      else nudge(0, amount);
    } else if (event.key === "Escape") {
      setTool("select");
      setSelectedIds([]);
      setDrag(null);
      setMenuOpen(false);
      setPaletteOpen(false);
    } else if (!mod && !event.altKey && (key === "[" || key === "]")) {
      showStep(key === "]" ? storyAt + 1 : storyAt - 1);
    } else if (!mod && !event.altKey && key === "q") {
      setLocked((value) => !value);
    } else if (!mod && !event.altKey && !event.shiftKey) {
      const next = TOOLS.find((t) => t.key === key || t.digit === key);
      if (next) pickTool(next.id);
    }
  };
  // The latest handlers, reached through window and document so keys and the clipboard work wherever focus sits in the page.
  const handlers = useRef({ onKeyDown, onCopy, onPaste });
  handlers.current = { onKeyDown, onCopy, onPaste };
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => handlers.current.onKeyDown(event);
    const copy = (event: ClipboardEvent) => handlers.current.onCopy(event, false);
    const cut = (event: ClipboardEvent) => handlers.current.onCopy(event, true);
    const paste = (event: ClipboardEvent) => handlers.current.onPaste(event);
    window.addEventListener("keydown", keydown);
    document.addEventListener("copy", copy);
    document.addEventListener("cut", cut);
    document.addEventListener("paste", paste);
    return () => {
      window.removeEventListener("keydown", keydown);
      document.removeEventListener("copy", copy);
      document.removeEventListener("cut", cut);
      document.removeEventListener("paste", paste);
    };
  }, []);

  const dragged = drag?.kind === "move" || drag?.kind === "resize" ? elements.map((e) => previewed(e, drag)) : elements;
  // A box or a note grows to hold its words as they are typed, as it will once they are saved.
  const shown =
    editing === null
      ? dragged
      : dragged.map((e) => ((e.type === "box" || e.type === "note") && e.id === editing.id ? { ...e, h: Math.max(e.h, boxHeightForLabel(e.w, editing.value.trim())) } : e));
  const items = shown.filter(isItem);
  const ink = shown.filter((e): e is Ink => !isItem(e));
  const draftNote = editing?.draft === undefined ? null : newNote(editing.at, editing.value, color);
  const s = view.scale;
  const erasing = drag?.kind === "erase" ? drag.ids : [];
  const preview = drag?.kind === "shape" ? drag : null;
  const stroke = COLOR_CSS[theme][color];
  const panelColor = selected[0]?.color ?? (selected.length > 0 ? "default" : color);
  const arrowsSelected = selected.filter((e): e is Extract<Element, { type: "arrow" }> => e.type === "arrow");
  const showPanel = selected.length > 0 || tool === "box" || tool === "arrow" || tool === "line" || tool === "pen" || tool === "text" || tool === "note";
  // The style panel starts at the top left. When a new selection is under it there but not at the bottom left, it moves down,
  // and stays there while the next selection leaves it free, so a repeated press on one of its buttons does not miss.
  // Decided once per selection, for the view a glide ends at, so it does not jump during a drag.
  const panelOpen = showPanel && !menuOpen;
  const selectionKey = selection.join(" ");
  useLayoutEffect(() => {
    const panel = styleRef.current?.firstElementChild?.getBoundingClientRect();
    const { x, y, scale } = heading.current ?? viewRef.current;
    const box = doc === null ? null : contentBounds(doc, selected);
    if (panel === undefined || box === null) return setPanelLow(false);
    const onScreen = { x: (box.x - x) * scale, y: (box.y - y) * scale, w: box.w * scale, h: box.h * scale };
    const top = { x: PANEL_GAP, y: 0, w: panel.width, h: panel.height };
    const low = { ...top, y: sizeRef.current.h - panel.height - PANEL_GAP };
    setPanelLow((now) => (now || intersects(onScreen, top)) && !intersects(onScreen, low));
  }, [selectionKey, panelOpen]);
  const bounds = doc === null ? null : contentBounds(doc);
  const lost = bounds !== null && (bounds.x > view.x + size.w / s || bounds.x + bounds.w < view.x || bounds.y > view.y + size.h / s || bounds.y + bounds.h < view.y);
  const questions = elements.filter((e) => e.type === "card" && isOpen(e.card));
  const goTo = (element: Element) => {
    userMoved.current = true;
    const target = elementBounds(element, elements);
    glide((now) => fitView(target, now.w, now.h));
  };
  const showStep = (at: number) => {
    const next = story[at];
    if (next === undefined) return;
    setStepId(next.id);
    goTo(next);
  };
  const showQuestion = () => {
    // Each press goes on to the next one.
    const at = questions.findIndex((e) => selectedIds.includes(e.id));
    const next = questions[(at + 1) % questions.length]!;
    goTo(next);
    setTool("select");
    setSelectedIds([next.id]);
  };
  const hint = doc?.elements.length === 0 && editing === null && !menuOpen ? hintFor(tool, selected) : null;

  // A menu, palette, or panel that unmounts with focus inside drops focus on the body. Focus the
  // person moved elsewhere stays where it went.
  useEffect(() => {
    if (document.activeElement === null || document.activeElement === document.body) rootRef.current?.focus({ preventScroll: true });
  }, [menuOpen, paletteOpen, showPanel, selected.length]);
  useEffect(() => {
    if (menuOpen && newName === null) menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [menuOpen, newName]);
  useEffect(() => {
    if (deleteName !== null) {
      wasDeleting.current = true;
      return;
    }
    if (!wasDeleting.current) return;
    wasDeleting.current = false;
    rootRef.current?.focus({ preventScroll: true });
  }, [deleteName]);
  const cursor = drag?.kind === "pan" ? "grabbing" : tool === "hand" ? "grab" : tool === "eraser" ? ERASER_CURSOR : tool === "select" ? "default" : "crosshair";

  const previewArrow = (() => {
    if (preview === null || (tool !== "arrow" && tool !== "line")) return null;
    const from = boxAt(elements, preview.start);
    const to = boxAt(elements, preview.current);
    const arrow = {
      type: "arrow" as const,
      id: "preview",
      x1: preview.start.x,
      y1: preview.start.y,
      x2: preview.current.x,
      y2: preview.current.y,
      ...(from !== undefined && to !== undefined && from !== to ? { from, to } : {}),
    };
    return sketchArrow(arrowPoints(arrow, elements), tool === "line" ? "none" : "end", seedOf("preview"), stroke);
  })();
  const previewBox = preview !== null && tool === "box" ? normalized(preview.start, preview.current) : null;

  const pad = 4 / s;
  const outlines = selected.map((e) => {
    const b = elementBounds(shown.find((live) => live.id === e.id) ?? e, shown);
    return { id: e.id, x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 };
  });
  const group = outlines.length > 1 ? union(outlines) : null;
  const handleBox = selected.length === 1 && isBlock(selected[0]!) && drag?.kind !== "move" ? outlines[0] : undefined;
  const hovered = hoverBox === null ? undefined : elements.find((e) => e.id === hoverBox);
  const canvasNames = doc && !names.includes(doc.name) ? [doc.name, ...names] : names;

  return (
    <div
      ref={rootRef}
      className={["cv-root", narrow && "cv-narrow", touch && "cv-touch"].filter(Boolean).join(" ")}
      tabIndex={0}
      aria-busy={doc === null && error === null}
    >
      <div ref={frameRef} className="cv-frame" style={{ top: docks.top, bottom: docks.bottom }}>
        <div
          ref={surfaceRef}
          className="cv-surface"
          style={{ cursor }}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={releasePointer}
          onPointerCancel={releasePointer}
          onPointerLeave={() => {
            if (drag === null) pointerRef.current = null;
          }}
          onDoubleClick={onDoubleClick}
        >
        <ItemLayer
          items={items}
          view={view}
          theme={theme}
          selection={selection}
          erasing={erasing}
          usable={tool === "select"}
          settled={drag === null}
          actions={itemActions}
        />
        <svg ref={svgRef} width={size.w} height={size.h} viewBox={`${view.x} ${view.y} ${size.w / s} ${size.h / s}`} className="cv-svg">
          {ink.map((e) => (
            <Shape
              key={e.id}
              element={e}
              route={e.type === "arrow" ? arrowPoints(e, shown) : null}
              labelAt={e.type === "arrow" ? arrowLabelRect(e, shown) : null}
              theme={theme}
              faded={erasing.includes(e.id)}
              hideText={editing?.id === e.id}
              movable={tool === "select"}
            />
          ))}
          <g pointerEvents="none">
            {draftNote ? <Shape element={draftNote} route={null} labelAt={null} theme={theme} faded={false} hideText movable={false} /> : null}
            {hovered !== undefined && isBlock(hovered) ? (
              <rect
                x={hovered.x - 6 / s}
                y={hovered.y - 6 / s}
                width={hovered.w + 12 / s}
                height={hovered.h + 12 / s}
                rx={8 / s}
                fill="none"
                stroke="var(--accent)"
                strokeOpacity={0.35}
                strokeWidth={8 / s}
              />
            ) : null}
            {previewBox !== null && previewBox.w >= 1 && previewBox.h >= 1 ? (
              <g transform={`translate(${previewBox.x} ${previewBox.y})`}>
                <Strokes paths={sketchBox(previewBox.w, previewBox.h, seedOf("preview"), stroke)} />
              </g>
            ) : null}
            {previewArrow ? <Strokes paths={previewArrow} /> : null}
            {drag?.kind === "stroke" ? <Strokes paths={[sketchFreehand(drag.points, stroke, false)]} /> : null}
            {outlines.map((o) => (
              <rect key={o.id} x={o.x} y={o.y} width={o.w} height={o.h} fill="none" stroke="var(--accent)" strokeWidth={1 / s} />
            ))}
            {group ? (
              <rect
                x={group.x - pad}
                y={group.y - pad}
                width={group.w + pad * 2}
                height={group.h + pad * 2}
                fill="none"
                stroke="var(--accent)"
                strokeWidth={1 / s}
                strokeDasharray={`${4 / s} ${4 / s}`}
              />
            ) : null}
            {drag?.kind === "marquee"
              ? (() => {
                  const area = normalized(drag.start, drag.current);
                  return <rect x={area.x} y={area.y} width={area.w} height={area.h} fill="var(--accent)" fillOpacity={0.08} stroke="var(--accent)" strokeWidth={1 / s} />;
                })()
              : null}
          </g>
          {handleBox
            ? HANDLES.map((handle) => {
                // Side handles only once the box is big enough to tell them from the corners.
                if (handle.length === 1 && (handleBox.w * s < (touch ? 72 : 40) || handleBox.h * s < (touch ? 72 : 40))) return null;
                const side = (touch ? 28 : 8) / s;
                const hx = handle.includes("w") ? handleBox.x : handle.includes("e") ? handleBox.x + handleBox.w : handleBox.x + handleBox.w / 2;
                const hy = handle.includes("n") ? handleBox.y : handle.includes("s") ? handleBox.y + handleBox.h : handleBox.y + handleBox.h / 2;
                return (
                  <rect
                    key={handle}
                    data-handle={handle}
                    x={hx - side / 2}
                    y={hy - side / 2}
                    width={side}
                    height={side}
                    rx={2 / s}
                    fill="var(--bg)"
                    stroke="var(--accent)"
                    strokeWidth={1 / s}
                    style={{ cursor: HANDLE_CURSOR[handle] }}
                  />
                );
              })
            : null}
        </svg>
        </div>
        {editing !== null && doc !== null ? (
          <TextEditor
            // A fresh editor per session: a reused one has already committed and keeps stale text.
            key={editing.id ?? `new ${editing.at.x},${editing.at.y}`}
            editing={editing}
            doc={{ ...doc, elements: shown }}
            view={view}
            theme={theme}
            color={color}
            onType={(value) => setEditing((current) => (current === null ? null : { ...current, value }))}
            onCommit={commitEditing}
          />
        ) : null}
      </div>

      {doc === null && error === null ? (
        <div className="cv-empty" role="status" aria-live="polite">
          <div className="cv-empty-title">Opening canvas…</div>
        </div>
      ) : null}
      {doc === null && error !== null ? (
        <div className="cv-empty cv-error" role="alert">
          <div className="cv-empty-title">Couldn't open this canvas</div>
          <div className="cv-empty-line">{error}</div>
          <button type="button" className="cv-primary" onClick={() => load()}>
            Try again
          </button>
        </div>
      ) : null}
      {doc !== null && doc.elements.length === 0 && editing === null && drag === null ? (
        <div className="cv-empty">
          <div className="cv-empty-title">Pick a tool &amp; start drawing!</div>
          <div className="cv-empty-line">{narrow ? `Hold ${modKey(agent)} and scroll to zoom. Two fingers move the canvas.` : "Agents put cards, charts and pages here too. A sticky note goes to the thread beside the canvas."}</div>
        </div>
      ) : null}

      <div ref={topRef} className="cv-top">
        <div className="cv-top-row">
          <button
            ref={menuButtonRef}
            type="button"
            className="cv-btn cv-fill"
            aria-label="Main menu"
            title="Canvases and canvas actions"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? "canvas-menu" : undefined}
            onClick={() => {
              setMenuOpen((value) => !value);
              setPaletteOpen(false);
              setNewName(null);
            }}
          >
            <MenuIcon />
          </button>
          <span className="cv-name" title={doc?.name}>
            {doc?.name}
          </span>
          <div className="cv-group">
            <button type="button" className="cv-btn" aria-label="Undo" title="Undo — Cmd+Z" onClick={() => step("undo")}>
              <UndoIcon />
            </button>
            <button type="button" className="cv-btn" aria-label="Redo" title="Redo — Cmd+Shift+Z" onClick={() => step("redo")}>
              <RedoIcon />
            </button>
          </div>
          <div className="cv-group cv-end">
            <button type="button" className="cv-btn" aria-label="Zoom out" title="Zoom out — Cmd+-" onClick={() => zoomTo((v) => v / 1.1)}>
              <ZoomOutIcon />
            </button>
            <button type="button" className="cv-zoom" aria-label="Reset zoom" title="Reset zoom — Cmd+0" onClick={() => zoomTo(() => 1)}>
              {Math.round(s * 100)}%
            </button>
            <button type="button" className="cv-btn" aria-label="Zoom in" title="Zoom in — Cmd++" onClick={() => zoomTo((v) => v * 1.1)}>
              <ZoomInIcon />
            </button>
          </div>
        </div>
      </div>
      {hint ? (
        <div className="cv-hint" style={{ bottom: docks.bottom + 8 }}>
          {hint}
        </div>
      ) : null}

      {menuOpen ? (
        <>
          <div className="cv-scrim" onPointerDown={() => closeMenu(true)} />
          <div ref={menuRef} id="canvas-menu" className="cv-island cv-menu" role="menu" aria-label="Canvases and canvas actions"
            // WebKit on a Mac gives a pressed button no focus: the menu takes it, so the press does not close the menu.
            tabIndex={-1}
            onKeyDown={onMenuKeyDown}
            onBlur={(event) => {
              const next = event.relatedTarget as Node | null;
              if (next === null || !event.currentTarget.contains(next)) closeMenu(false);
            }}
          >
            <div className="cv-menu-label">Canvases</div>
            {canvasNames.map((n) => (
              <button
                key={n}
                type="button"
                role="menuitem"
                className="cv-menu-item"
                aria-current={n === doc?.name}
                onClick={() => {
                  setMenuOpen(false);
                  if (n !== doc?.name) pick(n);
                }}
              >
                <span className="cv-check">{n === doc?.name ? <CheckIcon /> : null}</span>
                <span className="cv-truncate">{n}</span>
              </button>
            ))}
            {newName === null ? (
              <button type="button" role="menuitem" className="cv-menu-item" onClick={() => setNewName("")}>
                <span className="cv-check">
                  <ZoomInIcon />
                </span>
                New canvas…
              </button>
            ) : (
              <div className="cv-new">
                <label className="cv-menu-label" htmlFor="canvas-name">
                  Canvas name
                </label>
                <input
                  id="canvas-name"
                  autoFocus
                  className="cv-field"
                  placeholder="Name, then Enter"
                  aria-label="New canvas name"
                  value={newName}
                  maxLength={80}
                  onChange={(event) => setNewName(event.target.value)}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === "Enter" && newName.trim() !== "") {
                      setMenuOpen(false);
                      pick(newName.trim());
                    } else if (event.key === "Escape") setNewName(null);
                  }}
                />
                {names.includes(newName.trim()) && <p className="cv-menu-label">This name already exists. Open it to continue.</p>}
                <button
                  type="button"
                  className="cv-menu-item"
                  disabled={!newName.trim()}
                  onClick={() => {
                    setMenuOpen(false);
                    pick(newName.trim());
                  }}
                >
                  {names.includes(newName.trim()) ? "Open canvas" : "Create canvas"}
                </button>
              </div>
            )}
            <div className="cv-menu-sep" />
            <button
              type="button"
              role="menuitem"
              className="cv-menu-item"
              onClick={() => {
                setMenuOpen(false);
                fit();
              }}
            >
              <span className="cv-check">
                <FitIcon />
              </span>
              Zoom to fit
              <span className="cv-shortcut">Shift+1</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="cv-menu-item"
              disabled={!imageCopy}
              title={imageCopy ? undefined : "kagan puts a PNG on the clipboard on macOS and Windows only."}
              onClick={() => void copyImage()}
            >
              <span className="cv-check">
                <DuplicateIcon />
              </span>
              <span>
                Copy as image
                {imageCopy ? null : <span className="cv-menu-note">macOS or Windows</span>}
              </span>
            </button>
            <button type="button" role="menuitem" className="cv-menu-item" onClick={clear}>
              <span className="cv-check">
                <TrashIcon />
              </span>
              Reset the canvas
            </button>
            <button
              type="button"
              role="menuitem"
              className="cv-menu-item"
              onClick={() => {
                setMenuOpen(false);
                setDeleteName(doc?.name ?? null);
              }}
            >
              <span className="cv-check">
                <TrashIcon />
              </span>
              Delete this canvas
            </button>
          </div>
        </>
      ) : null}

      <div ref={styleRef} className="cv-style" style={panelLow ? { bottom: docks.bottom + PANEL_GAP } : { top: docks.top }}>
        {panelOpen ? (
          <div className="cv-island cv-panel" aria-label="Drawing style">
            <section>
              <h3>Stroke</h3>
              <div className="cv-row">
                {TOP_PICKS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className="cv-swatch"
                    aria-label={c}
                    title={c}
                    aria-pressed={panelColor === c}
                    style={{ background: COLOR_CSS[theme][c] }}
                    onClick={() => recolor(c)}
                  />
                ))}
                <span className="cv-divider" />
                <button
                  type="button"
                  className="cv-swatch cv-swatch-current"
                  aria-label="More colors"
                  title="More colors"
                  aria-expanded={paletteOpen}
                  style={{ background: COLOR_CSS[theme][panelColor] }}
                  onClick={() => setPaletteOpen((value) => !value)}
                />
              </div>
              {paletteOpen ? (
                <div className="cv-palette">
                  {COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className="cv-swatch"
                      aria-label={c}
                      title={c}
                      aria-pressed={panelColor === c}
                      style={{ background: COLOR_CSS[theme][c] }}
                      onClick={() => {
                        recolor(c);
                        setPaletteOpen(false);
                      }}
                    />
                  ))}
                </div>
              ) : null}
            </section>
            {arrowsSelected.length > 0 ? (
              <section>
                <h3>Arrowheads</h3>
                <div className="cv-row">
                  {HEADS.map((heads) => (
                    <button
                      key={heads}
                      type="button"
                      className="cv-btn cv-fill"
                      aria-label={`Arrowheads: ${heads}`}
                      title={heads}
                      aria-pressed={arrowsSelected.every((a) => (a.heads ?? "end") === heads)}
                      onClick={() => setHeads(heads)}
                    >
                      <HeadsIcon heads={heads} />
                    </button>
                  ))}
                </div>
              </section>
            ) : null}
            {selected.length > 0 ? (
              <section>
                <h3>Actions</h3>
                <div className="cv-row">
                  <button type="button" className="cv-btn cv-fill" aria-label="Duplicate" title="Duplicate — Cmd+D" onClick={duplicateSelected}>
                    <DuplicateIcon />
                  </button>
                  <button type="button" className="cv-btn cv-fill" aria-label="Delete" title="Delete" onClick={removeSelected}>
                    <TrashIcon />
                  </button>
                </div>
              </section>
            ) : null}
          </div>
        ) : null}
      </div>

      <div ref={dockRef} className="cv-dock">
        {lost ? (
          <button type="button" className="cv-island cv-pill" onClick={fit}>
            Scroll back to content
          </button>
        ) : null}

        {questions.length > 0 ? (
          <button type="button" className="cv-island cv-pill cv-waiting" onClick={showQuestion}>
            {questions.length === 1 ? "1 card needs your answer" : `${questions.length} cards need your answer`}
          </button>
        ) : null}

        {story.length > 1 ? <StoryBar at={storyAt} count={story.length} onGo={showStep} /> : null}

        <Toolbar tool={tool} locked={locked} onPick={pickTool} onLock={() => setLocked((value) => !value)} />
      </div>
      {deleteName !== null ? <ConfirmDelete name={deleteName} onKeep={() => setDeleteName(null)} onDelete={removeDiagram} /> : null}
    </div>
  );
}

function ConfirmDelete({ name, onKeep, onDelete }: { name: string; onKeep: () => void; onDelete: () => void }) {
  const keepRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    keepRef.current?.focus();
  }, []);
  return (
    <div className="cv-modal" onPointerDown={onKeep}>
      <div
        className="cv-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="delete-title"
        aria-describedby="delete-body"
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onKeep();
          }
          // Two buttons, so Tab cycles between them instead of leaving the dialog.
          if (event.key === "Tab") {
            event.preventDefault();
            (document.activeElement === keepRef.current ? deleteRef : keepRef).current?.focus();
          }
        }}
      >
        <h2 id="delete-title">Delete “{name}”?</h2>
        <p id="delete-body">Its shapes will be removed. Deleting a canvas cannot be undone.</p>
        <div className="cv-dialog-actions">
          <button ref={keepRef} type="button" className="cv-outline" onClick={onKeep}>
            Keep canvas
          </button>
          <button ref={deleteRef} type="button" className="cv-danger" onClick={onDelete}>
            Delete canvas
          </button>
        </div>
      </div>
    </div>
  );
}

export function App() {
  return (
    <>
      <Canvas />
      <Toasts />
    </>
  );
}

