import type { Item } from "./blocks.ts";
import { FONT_FAMILY, LABEL_FONT } from "./constants.ts";
import type { Rect } from "./layout.ts";

const PAD = 32;

// The drawing as a self-contained SVG: cropped to its content, with the theme's CSS variables
// written in as colors and the font embedded, so it renders the same outside this page.
export function standaloneSvg(inner: string, bounds: Rect, resolve: (name: string) => string, background: string, fontCss: string): string {
  const x = bounds.x - PAD;
  const y = bounds.y - PAD;
  const w = bounds.w + PAD * 2;
  const h = bounds.h + PAD * 2;
  const body = inner.replace(/var\((--[\w-]+)(?:,\s*([^)]+))?\)/g, (_match, name: string, fallback?: string) => resolve(name) || fallback?.trim() || "currentColor");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${w} ${h}" width="${w}" height="${h}">`
    + `<style>${fontCss}</style><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${background}"/>${body}</svg>`;
}

const escaped = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

/** A card or a visual in the copied image: its place and its name. WebKit refuses to read back an image that holds HTML. */
export function itemFrame(item: Item): string {
  const name = item.title || (item.type === "card" ? item.card.type : "visual");
  return `<rect x="${item.x}" y="${item.y}" width="${item.w}" height="${item.h}" rx="8" fill="var(--surface)" stroke="var(--line)"/>`
    + `<text x="${item.x + 14}" y="${item.y + 26}" font-size="${LABEL_FONT}" font-family="${escaped(FONT_FAMILY)}" fill="var(--muted)">${escaped(name)}</text>`;
}
