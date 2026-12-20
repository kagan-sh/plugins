// The pinned bundle and its pure helpers: every supported machine resolves to a verified
// release asset, and anything else is refused so the panel says so instead of downloading.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUNDLED_MAX_BYTES,
  BUNDLED_VERSION,
  WEBVIEW_ENDPOINT_NEW,
  WEBVIEW_ENDPOINT_OLD,
  archiveArgs,
  assetFor,
  bundleDir,
  launcherEnv,
  needsInstall,
  parseLauncherVersion,
  patchWorkbenchWebviewEndpoint,
} from '../bundle.js';

test('the pinned version is stamped into every download URL', () => {
  assert.match(BUNDLED_VERSION, /^\d+\.\d+\.\d+$/);
  for (const [platform, arch] of [['linux', 'x64'], ['darwin', 'arm64'], ['win32', 'x64']]) {
    const asset = assetFor(platform, arch);
    assert.ok(asset);
    assert.ok(asset.url.includes(`/download/${BUNDLED_VERSION}/${asset.archive}`));
    assert.ok(asset.url.startsWith('https://github.com/VSCodium/vscodium/releases/download/'));
  }
});

test('every supported platform and architecture resolves to its release asset', () => {
  assert.deepEqual(assetFor('linux', 'x64'), {
    url: `https://github.com/VSCodium/vscodium/releases/download/${BUNDLED_VERSION}/VSCodium-linux-x64-${BUNDLED_VERSION}.tar.gz`,
    archive: `VSCodium-linux-x64-${BUNDLED_VERSION}.tar.gz`,
    sha256: 'ca1895aa040bd91a09c709d79eac7862d8c1aa0237fdc25b503deeb8bcd87efd',
    launcher: 'codium/bin/codium',
    maxBytes: BUNDLED_MAX_BYTES,
  });
  assert.deepEqual(assetFor('linux', 'arm64'), {
    url: `https://github.com/VSCodium/vscodium/releases/download/${BUNDLED_VERSION}/VSCodium-linux-arm64-${BUNDLED_VERSION}.tar.gz`,
    archive: `VSCodium-linux-arm64-${BUNDLED_VERSION}.tar.gz`,
    sha256: '9f270ae242561812acd02be9cf5c13c848da359b356327adfe44b815a9532309',
    launcher: 'codium/bin/codium',
    maxBytes: BUNDLED_MAX_BYTES,
  });
  assert.deepEqual(assetFor('darwin', 'x64'), {
    url: `https://github.com/VSCodium/vscodium/releases/download/${BUNDLED_VERSION}/VSCodium-darwin-x64-${BUNDLED_VERSION}.zip`,
    archive: `VSCodium-darwin-x64-${BUNDLED_VERSION}.zip`,
    sha256: '6f11e188a16decf417623a94593370ee87fc40445d09c0ff49e30af57a5087f5',
    launcher: 'codium/VSCodium.app/Contents/Resources/app/bin/codium',
    maxBytes: BUNDLED_MAX_BYTES,
  });
  assert.deepEqual(assetFor('darwin', 'arm64'), {
    url: `https://github.com/VSCodium/vscodium/releases/download/${BUNDLED_VERSION}/VSCodium-darwin-arm64-${BUNDLED_VERSION}.zip`,
    archive: `VSCodium-darwin-arm64-${BUNDLED_VERSION}.zip`,
    sha256: 'ade8f5e0ebf47e5ea9e2478844f150c68e43def192b6f8be05d0329d25ec0917',
    launcher: 'codium/VSCodium.app/Contents/Resources/app/bin/codium',
    maxBytes: BUNDLED_MAX_BYTES,
  });
  assert.deepEqual(assetFor('win32', 'x64'), {
    url: `https://github.com/VSCodium/vscodium/releases/download/${BUNDLED_VERSION}/VSCodium-win32-x64-${BUNDLED_VERSION}.zip`,
    archive: `VSCodium-win32-x64-${BUNDLED_VERSION}.zip`,
    sha256: 'a1090868af8ac0ac04c22d79fdd02246fa115a78daf38a741d8db06df1753c1d',
    launcher: 'codium/bin/codium.cmd',
    maxBytes: BUNDLED_MAX_BYTES,
  });
  assert.deepEqual(assetFor('win32', 'arm64'), {
    url: `https://github.com/VSCodium/vscodium/releases/download/${BUNDLED_VERSION}/VSCodium-win32-arm64-${BUNDLED_VERSION}.zip`,
    archive: `VSCodium-win32-arm64-${BUNDLED_VERSION}.zip`,
    sha256: 'fa90eb32767212403885e01aa1b8b872ed786fa000e6ef96570f95ffbc8bb3eb',
    launcher: 'codium/bin/codium.cmd',
    maxBytes: BUNDLED_MAX_BYTES,
  });
});

test('every digest is a sha256 and every cap covers its archive', () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    for (const arch of ['x64', 'arm64']) {
      const asset = assetFor(platform, arch);
      assert.ok(asset);
      assert.match(asset.sha256, /^[0-9a-f]{64}$/, `${platform}/${arch} digest`);
      assert.ok(asset.maxBytes >= 200 * 1024 * 1024, `${platform}/${arch} cap`);
      assert.ok(asset.launcher.startsWith('codium/'), `${platform}/${arch} launcher stays in the data folder`);
    }
  }
  assert.equal(BUNDLED_MAX_BYTES, 314572800);
});

test('rust OS and architecture names resolve to the same assets', () => {
  assert.deepEqual(assetFor('macos', 'x86_64'), assetFor('darwin', 'x64'));
  assert.deepEqual(assetFor('macos', 'aarch64'), assetFor('darwin', 'arm64'));
  assert.deepEqual(assetFor('linux', 'x86_64'), assetFor('linux', 'x64'));
  assert.deepEqual(assetFor('linux', 'aarch64'), assetFor('linux', 'arm64'));
  assert.deepEqual(assetFor('windows', 'x86_64'), assetFor('win32', 'x64'));
  assert.deepEqual(assetFor('windows', 'aarch64'), assetFor('win32', 'arm64'));
  for (const [platform, arch] of [['macos', 'x86_64'], ['macos', 'aarch64'], ['linux', 'x86_64'], ['linux', 'aarch64'], ['windows', 'x86_64'], ['windows', 'aarch64']]) {
    assert.ok(assetFor(platform, arch), `${platform}/${arch} resolves`);
  }
});

test('a machine VSCodium ships no bundle for is refused', () => {
  assert.equal(assetFor('linux', 'ppc64'), null);
  assert.equal(assetFor('darwin', 'ia32'), null);
  assert.equal(assetFor('sunos', 'x64'), null);
  assert.equal(assetFor('freebsd', 'arm64'), null);
});

test('anything but the pinned version installs again', () => {
  assert.equal(needsInstall(BUNDLED_VERSION), false);
  assert.equal(needsInstall(null), true);
  assert.equal(needsInstall(undefined), true);
  assert.equal(needsInstall(''), true);
  assert.equal(needsInstall('1.0.0'), true);
});

test('a tarball names its compression and a zip does not', () => {
  assert.deepEqual(archiveArgs('VSCodium-linux-x64-1.143.17232.tar.gz', '/data/codium'), [
    '-xzf', 'VSCodium-linux-x64-1.143.17232.tar.gz', '-C', '/data/codium',
  ]);
  assert.deepEqual(archiveArgs('VSCodium-win32-x64-1.143.17232.zip', 'C:\\data\\codium'), [
    '-xf', 'VSCodium-win32-x64-1.143.17232.zip', '-C', 'C:\\data\\codium',
  ]);
});

test('patchWorkbenchWebviewEndpoint rewrites the pinned getter once and is idempotent', () => {
  const source = `prefix;${WEBVIEW_ENDPOINT_OLD}suffix`;
  const patched = patchWorkbenchWebviewEndpoint(source);
  assert.equal(patched, `prefix;${WEBVIEW_ENDPOINT_NEW}suffix`);
  assert.equal(patchWorkbenchWebviewEndpoint(patched), null);
  assert.throws(() => patchWorkbenchWebviewEndpoint('unrelated workbench source'), /webviewExternalEndpoint/);
});

test('only Linux sets the ozone hint, so a child cannot inherit a Wayland session', () => {
  assert.deepEqual(launcherEnv('linux'), { ELECTRON_OZONE_PLATFORM_HINT: 'x11' });
  assert.equal(launcherEnv('darwin'), undefined);
  assert.equal(launcherEnv('win32'), undefined);
});

test('the launcher version is its first dotted triple', () => {
  assert.equal(parseLauncherVersion(`${BUNDLED_VERSION}\nabc123\nx64`), BUNDLED_VERSION);
  assert.equal(parseLauncherVersion('1.2.3'), '1.2.3');
  assert.equal(parseLauncherVersion(''), null);
  assert.equal(parseLauncherVersion('no version here'), null);
  assert.equal(parseLauncherVersion(null), null);
  assert.equal(parseLauncherVersion(undefined), null);
});

test('the bundle lives in the data folder, next to the server files', () => {
  assert.equal(bundleDir('/data/plugins/vscodium/data/'), '/data/plugins/vscodium/data/codium');
  assert.equal(bundleDir('C:\\Users\\me\\AppData\\kagan\\data'), 'C:\\Users\\me\\AppData\\kagan\\data\\codium');
  assert.throws(() => bundleDir(undefined), /data folder is missing/);
  assert.throws(() => bundleDir('relative'), /data folder is missing/);
});
