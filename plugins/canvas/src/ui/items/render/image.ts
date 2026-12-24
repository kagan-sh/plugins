import { call } from "../../client.ts";

const loaded = new Map<string, Promise<string>>();

async function load(file: string): Promise<string> {
  const first = await call({ call: "image", file, part: 0 });
  const parts = [first.data];
  for (let part = 1; part < first.parts; part++) parts.push((await call({ call: "image", file, part })).data);
  return `data:${first.type};base64,${parts.join("")}`;
}

/** A picture from the plugin's picture folder as a data: URL, read once per page. */
export function imageUrl(file: string): Promise<string> {
  const known = loaded.get(file);
  if (known !== undefined) return known;
  const url = load(file);
  loaded.set(file, url);
  url.catch(() => loaded.delete(file));
  return url;
}
