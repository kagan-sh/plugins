/** kagan writes a PNG to the clipboard on macOS and Windows only, and returns an error on Linux. */
export function canCopyImage(userAgent: string): boolean {
  return !/Linux/i.test(userAgent);
}

/** The panel gets no platform from the host, so the hint on screen reads the user agent. */
export function modKey(userAgent: string): string {
  return /Macintosh|Mac OS X|iPhone|iPad/.test(userAgent) ? "⌘" : "Ctrl";
}
