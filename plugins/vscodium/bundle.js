// The bundled VSCodium release this plugin downloads, verifies and runs.
// Pure helpers with no kagan imports, so `node --test` runs them.
// The installed launcher itself is the source of truth: runtime.js compares its
// `--version` output against BUNDLED_VERSION when the remembered version is missing or
// after a start that does not end in a running editor.

import { isAbsolute, normalPath } from './paths.js';

/** The pinned VSCodium release. Every URL and digest below was read from its GitHub release. */
export const BUNDLED_VERSION = '1.143.17232';

/** 300 MiB: covers the largest bundled archive (~232 MB) with headroom. */
export const BUNDLED_MAX_BYTES = 314572800;

const RELEASE_BASE = `https://github.com/VSCodium/vscodium/releases/download/${BUNDLED_VERSION}`;

/**
 * @typedef {{ url: string, archive: string, sha256: string, launcher: string, maxBytes: number }} BundledAsset
 * `launcher` is the `powers.sidecar[].program` path, relative to the plugin data folder.
 * Each archive holds its files at its root, so extracting into `${dataDir}/codium`
 * always lands the launcher where the manifest says.
 * @type {Record<string, Record<string, BundledAsset>>}
 */
const ASSETS = {
  linux: {
    x64: {
      url: `${RELEASE_BASE}/VSCodium-linux-x64-${BUNDLED_VERSION}.tar.gz`,
      archive: `VSCodium-linux-x64-${BUNDLED_VERSION}.tar.gz`,
      sha256: 'ca1895aa040bd91a09c709d79eac7862d8c1aa0237fdc25b503deeb8bcd87efd',
      launcher: 'codium/bin/codium',
      maxBytes: BUNDLED_MAX_BYTES,
    },
    arm64: {
      url: `${RELEASE_BASE}/VSCodium-linux-arm64-${BUNDLED_VERSION}.tar.gz`,
      archive: `VSCodium-linux-arm64-${BUNDLED_VERSION}.tar.gz`,
      sha256: '9f270ae242561812acd02be9cf5c13c848da359b356327adfe44b815a9532309',
      launcher: 'codium/bin/codium',
      maxBytes: BUNDLED_MAX_BYTES,
    },
  },
  darwin: {
    x64: {
      url: `${RELEASE_BASE}/VSCodium-darwin-x64-${BUNDLED_VERSION}.zip`,
      archive: `VSCodium-darwin-x64-${BUNDLED_VERSION}.zip`,
      sha256: '6f11e188a16decf417623a94593370ee87fc40445d09c0ff49e30af57a5087f5',
      launcher: 'codium/VSCodium.app/Contents/Resources/app/bin/codium',
      maxBytes: BUNDLED_MAX_BYTES,
    },
    arm64: {
      url: `${RELEASE_BASE}/VSCodium-darwin-arm64-${BUNDLED_VERSION}.zip`,
      archive: `VSCodium-darwin-arm64-${BUNDLED_VERSION}.zip`,
      sha256: 'ade8f5e0ebf47e5ea9e2478844f150c68e43def192b6f8be05d0329d25ec0917',
      launcher: 'codium/VSCodium.app/Contents/Resources/app/bin/codium',
      maxBytes: BUNDLED_MAX_BYTES,
    },
  },
  win32: {
    x64: {
      url: `${RELEASE_BASE}/VSCodium-win32-x64-${BUNDLED_VERSION}.zip`,
      archive: `VSCodium-win32-x64-${BUNDLED_VERSION}.zip`,
      sha256: 'a1090868af8ac0ac04c22d79fdd02246fa115a78daf38a741d8db06df1753c1d',
      launcher: 'codium/bin/codium.cmd',
      maxBytes: BUNDLED_MAX_BYTES,
    },
    arm64: {
      url: `${RELEASE_BASE}/VSCodium-win32-arm64-${BUNDLED_VERSION}.zip`,
      archive: `VSCodium-win32-arm64-${BUNDLED_VERSION}.zip`,
      sha256: 'fa90eb32767212403885e01aa1b8b872ed786fa000e6ef96570f95ffbc8bb3eb',
      launcher: 'codium/bin/codium.cmd',
      maxBytes: BUNDLED_MAX_BYTES,
    },
  },
};

/**
 * The pinned asset for this machine, or null when VSCodium ships no bundle for it.
 * kagan reports Rust's `std::env::consts::{OS, ARCH}` names (`macos`, `windows`,
 * `x86_64`, `aarch64`); Node uses `darwin`, `win32`, `x64`, `arm64`. Both spellings work.
 * @param {string} platform `process.platform`
 * @param {string} arch `process.arch`
 * @returns {BundledAsset | null}
 */
export function assetFor(platform, arch) {
  const os = platform === 'macos' ? 'darwin' : platform === 'windows' ? 'win32' : platform;
  const cpu = arch === 'x86_64' ? 'x64' : arch === 'aarch64' ? 'arm64' : arch;
  return ASSETS[os]?.[cpu] ?? null;
}

/**
 * Whether the bundled editor has to be (re)installed. The installed launcher's own
 * `--version` output decides: anything but the pinned version downloads again.
 * @param {unknown} installed the version the launcher reported, or null when it did not run
 * @returns {boolean}
 */
export function needsInstall(installed) {
  return installed !== BUNDLED_VERSION;
}

/**
 * Arguments that extract the staged archive into the target folder. GNU tar and bsdtar both
 * read `.tar.gz` and `.zip` with `-xf`; `-xzf` names the compression for the tarballs this
 * plugin downloads on Linux.
 * @param {string} archive the staged file name, inside the run's working folder
 * @param {string} targetDir the folder to extract into
 * @returns {string[]}
 */
export function archiveArgs(archive, targetDir) {
  const decompress = archive.endsWith('.zip') ? '-xf' : '-xzf';
  return [decompress, archive, '-C', targetDir];
}

/**
 * The child environment the editor needs. Only Linux needs anything: without the hint,
 * Electron picks Wayland and the bundled build misses its Wayland libraries.
 * @param {string} platform `process.platform`
 * @returns {Record<string, string> | undefined}
 */
export function launcherEnv(platform) {
  return platform === 'linux' ? { ELECTRON_OZONE_PLATFORM_HINT: 'x11' } : undefined;
}

/**
 * The first `major.minor.patch` in `codium --version` output, or null when it says nothing.
 * @param {unknown} stdout
 * @returns {string | null}
 */
export function parseLauncherVersion(stdout) {
  const match = typeof stdout === 'string' ? stdout.match(/\d+\.\d+\.\d+/) : null;
  return match ? match[0] : null;
}

/**
 * The folder the bundled editor lives in: `${dataDir}/codium`, the parent of every
 * `powers.sidecar[].program` that starts with `codium/`.
 * @param {unknown} dataDir
 * @returns {string}
 * @throws when the plugin data folder is missing
 */
export function bundleDir(dataDir) {
  if (typeof dataDir !== 'string' || !isAbsolute(dataDir)) {
    throw new Error('The plugin data folder is missing.');
  }
  return normalPath(`${dataDir.replace(/[\\/]+$/, '')}/codium`);
}

export const WEBVIEW_ENDPOINT_OLD =
  'get webviewExternalEndpoint(){let o=this.options.webviewEndpoint||this.productService.webviewContentExternalBaseUrlTemplate||"https://{{uuid}}.vscode-cdn.net/{{quality}}/{{commit}}/out/vs/workbench/contrib/webview/browser/pre/",e=this.payload?.get("webviewExternalEndpointCommit");return o.replace("{{commit}}",e??this.productService.commit??"ef65ac1ba57f57f2a3961bfe94aa20481caca4c6").replace("{{quality}}",(e?"insider":this.productService.quality)??"insider")}';

export const WEBVIEW_ENDPOINT_NEW =
  'get webviewExternalEndpoint(){let b=new URL("vs/workbench/contrib/webview/browser/pre/",globalThis._VSCODE_FILE_ROOT);return`${b.protocol}//{{uuid}}.localhost${b.port?":"+b.port:""}${b.pathname}`}';

/**
 * Rewrites the pinned serve-web workbench's `webviewExternalEndpoint` getter to a cross-origin
 * `{{uuid}}.localhost` URL on the running server's port so Kagan's loopback web-panel policy
 * allows Image, Audio, and Markdown preview iframes. Returns `null` when already patched; throws
 * when the pinned getter is missing.
 * @param {string} source
 * @returns {string | null}
 */
export function patchWorkbenchWebviewEndpoint(source) {
  if (source.includes(WEBVIEW_ENDPOINT_NEW)) return null;
  if (!source.includes(WEBVIEW_ENDPOINT_OLD)) {
    throw new Error('bundled VSCodium workbench.js did not match expected webviewExternalEndpoint');
  }
  return source.replace(WEBVIEW_ENDPOINT_OLD, WEBVIEW_ENDPOINT_NEW);
}
