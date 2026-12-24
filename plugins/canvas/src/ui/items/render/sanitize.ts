import DOMPurify from "dompurify";

export const BLOCK_TAGS = ["x-md", "x-mermaid", "x-vega", "x-code", "x-math", "x-image"];

// Pictures and other media come only from inside the visual (data: URLs) or from <x-image>. The
// page's rules block a remote one today, and it would be a tracking pixel if they ever loosened.
const MEDIA = new Set(["img", "image", "source", "video", "audio", "use"]);
const MEDIA_LINKS = new Set(["src", "srcset", "href", "xlink:href"]);
DOMPurify.addHook("uponSanitizeAttribute", (node, data) => {
  if (!MEDIA_LINKS.has(data.attrName) || !MEDIA.has(node.localName)) return;
  const value = data.attrValue.trim();
  if (!value.startsWith("data:") && !value.startsWith("#")) data.keepAttr = false;
});

/** The agent's HTML without scripts, handlers, frames and forms. Its `<style>` text comes back apart, because the page's rules refuse the element. */
export function sanitizeVisual(html: string): { fragment: DocumentFragment; css: string } {
  const fragment =
    DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      FORCE_BODY: true,
      ADD_TAGS: [...BLOCK_TAGS, "style"],
      ADD_ATTR: ["lang", "block", "file"],
      FORBID_TAGS: ["script", "iframe", "frame", "object", "embed", "form", "base", "link", "meta"],
    }) ?? new DocumentFragment();
  return { fragment, css: hoistStyles(fragment) };
}

export const sanitizeMarkup = (html: string): string => DOMPurify.sanitize(html);

/** A diagram library's SVG. Its labels may be HTML inside foreignObject, which DOMPurify drops unless told. */
export function sanitizeDiagram(svg: string): { fragment: DocumentFragment; css: string } {
  const fragment =
    DOMPurify.sanitize(svg, {
      RETURN_DOM_FRAGMENT: true,
      FORCE_BODY: true,
      USE_PROFILES: { svg: true, svgFilters: true, html: true },
      ADD_TAGS: ["style", "foreignObject"],
      HTML_INTEGRATION_POINTS: { foreignobject: true },
    }) ?? new DocumentFragment();
  return { fragment, css: hoistStyles(fragment) };
}

/** Takes every `<style>` out of the fragment and returns their text. */
function hoistStyles(root: DocumentFragment): string {
  return [...root.querySelectorAll("style")]
    .map((style) => {
      style.remove();
      return style.textContent ?? "";
    })
    .join("\n");
}
