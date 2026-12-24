/** Where agents and people put pictures for `<x-image file="...">`, inside the plugin's data folder. */
export const IMAGE_FOLDER = "images";
export const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
/** Bytes per part. Divisible by three, so the base64 parts join without padding, and under the 1 MiB page message cap. */
export const IMAGE_PART_BYTES = 384 * 1024;

const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** kagan's plugin runtime has no btoa. */
export function base64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const left = bytes.length - i;
    const bits = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    parts.push(
      ALPHABET[bits >> 18]! + ALPHABET[(bits >> 12) & 63]! + (left > 1 ? ALPHABET[(bits >> 6) & 63]! : "=") + (left > 2 ? ALPHABET[bits & 63]! : "="),
    );
  }
  return parts.join("");
}

/** One part of a picture. The name is a bare file name, so it cannot leave the folder. */
export async function imagePart(read: (path: string) => Promise<Uint8Array>, file: string, part: number): Promise<{ type: string; parts: number; data: string }> {
  const type = TYPES[/^[A-Za-z0-9][\w.-]*\.(\w+)$/.exec(file)?.[1]?.toLowerCase() ?? ""];
  if (type === undefined) throw new Error(`"${file}" is not a picture name. Use a plain name that ends in png, jpg, gif or webp.`);
  const bytes = await read(`${IMAGE_FOLDER}/${file}`);
  if (bytes.length > IMAGE_MAX_BYTES) throw new Error(`${file} is over 4 MiB`);
  const from = part * IMAGE_PART_BYTES;
  return { type, parts: Math.max(1, Math.ceil(bytes.length / IMAGE_PART_BYTES)), data: base64(bytes.subarray(from, from + IMAGE_PART_BYTES)) };
}
