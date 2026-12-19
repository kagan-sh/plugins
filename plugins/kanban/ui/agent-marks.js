// @ts-check
// A small distinct SVG mark for each agent kagan bundles a mark for.
import { agentMark } from "../agents.js";

const NS = "http://www.w3.org/2000/svg";

const GLYPHS = {
  "agents/claude.svg": { paths: ["M8 1.5v13M2.2 4.75l11.6 6.5M13.8 4.75L2.2 11.25"], stroke: 1.35 },
  "agents/codex.svg": { paths: ["M8 1.5l5.6 3.3v6.4L8 14.5l-5.6-3.3V4.8z", "M5.8 6.4L4.3 8l1.5 1.6M10.2 6.4L11.7 8l-1.5 1.6"], stroke: 1.15 },
  "agents/gemini.svg": { paths: ["M8 1l1.7 5.3L15 8l-5.3 1.7L8 15l-1.7-5.3L1 8l5.3-1.7z"], fill: true },
  "agents/copilot.svg": { paths: ["M3 5.5h4A1.5 1.5 0 0 1 8.5 7v2A1.5 1.5 0 0 1 7 10.5H3A1.5 1.5 0 0 1 1.5 9V7A1.5 1.5 0 0 1 3 5.5zM9 5.5h4A1.5 1.5 0 0 1 14.5 7v2a1.5 1.5 0 0 1-1.5 1.5H9a1.5 1.5 0 0 1-1.5-1.5V7A1.5 1.5 0 0 1 9 5.5z", "M6.5 7.8h3"], stroke: 1.15 },
  "agents/opencode.svg": { paths: ["M3 3.5L5.5 8 3 12.5M8 12.5h5"], stroke: 1.5 },
  "agents/cursor.svg": { paths: ["M3.5 2l9.5 5.1-4.3 1.3-1.4 4.4z"], fill: true },
  "agents/kimi.svg": { paths: ["M10.8 2.4a5.6 5.6 0 1 0 2.6 10.4 4.6 4.6 0 0 1-2.6-10.4z"], fill: true },
};

/** @param {string | null | undefined} agent */
export function agentGlyph(agent) {
  const mark = agentMark(agent);
  const glyph = mark ? GLYPHS[/** @type {keyof typeof GLYPHS} */ (mark)] : null;
  if (!glyph) return null;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  for (const d of glyph.paths) {
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", d);
    if (glyph.fill) {
      path.setAttribute("fill", "currentColor");
    } else {
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", "currentColor");
      path.setAttribute("stroke-width", String(glyph.stroke ?? 1.2));
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
    }
    svg.append(path);
  }
  return svg;
}
