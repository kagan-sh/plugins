// The address the panel loads: one VSCodium page for one folder, with a file to open.

import { openPosition } from './open.js';
import { isAbsolute, normalPath, windowsPath } from './paths.js';

/**
 * The page reads `folder` and `payload` once, at startup.
 * `gotoLineMode` tells it to read `:line:column` from the file path.
 * The file address uses the same host and port the page was served from.
 * @param {{ port: number, token: string, folder: string, file?: string | null, line?: number, column?: number }} options
 * @returns {string}
 * @throws when the port, token, folder or file is unusable, or the position is not a line and an optional column
 */
export function editorPageUrl(options) {
  const { port, token, folder, file, line, column } = options;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('The port must be a whole number from 1 to 65535.');
  }
  if (typeof token !== 'string' || token === '') throw new Error('The connection token is missing.');
  if (typeof folder !== 'string' || !isAbsolute(folder)) {
    throw new Error('This thread has no workspace folder yet.');
  }
  // The folder says which system wrote these paths, and a Windows path is written with forward
  // slashes in an address.
  const windows = windowsPath(folder);
  /** @param {string} path @returns {string} */
  const forward = (path) => (windows ? path.replaceAll('\\', '/') : path);
  const params = [
    `tkn=${encodeURIComponent(token)}`,
    `folder=${encodeURIComponent(forward(normalPath(folder, windows)))}`,
  ];
  if (file !== undefined && file !== null && file !== '') {
    if (typeof file !== 'string' || !isAbsolute(file)) {
      throw new Error('Give an absolute path.');
    }
    const position = openPosition(line, column);
    // Each segment is encoded alone, so # and ? stay part of the name and / keeps its place.
    // A Windows drive is its own segment, in lower case, as VSCodium writes its own file addresses.
    const segments = forward(file)
      .split('/')
      .filter(Boolean)
      .map((segment) => (/^[a-zA-Z]:$/.test(segment) ? segment.toLowerCase() : segment));
    let target = `/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`;
    if (position.line !== undefined) {
      target += `:${position.line}`;
      if (position.column !== undefined) target += `:${position.column}`;
    }
    /** @type {[string, string][]} */
    const payload = [['openFile', `vscode-remote://127.0.0.1:${port}${target}`]];
    if (position.line !== undefined) payload.push(['gotoLineMode', 'true']);
    params.push(`payload=${encodeURIComponent(JSON.stringify(payload))}`);
  }
  return `http://127.0.0.1:${port}/?${params.join('&')}`;
}
