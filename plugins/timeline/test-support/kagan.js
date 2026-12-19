// @ts-check
// Host modules replaced in tests of the plugin script; each call reaches the current test's fakes.
/** @type {any} */ const g = globalThis;
const fake = () => g.__timelineFake;

/** @param {string} path */
export const watch = (path) => fake().files.watch(path);
/** @param {string} path */
export const unwatch = (path) => fake().files.unwatch(path);
export const changed = () => fake().files.changed();
export const settings = () => fake().host.settings();
export const context = () => fake().host.context();
export const onContextChanged = () => fake().host.onContextChanged();
/** @param {string} url */
export const openUrl = (url) => fake().host.openUrl(url);
/**
 * @param {string} id
 * @param {unknown} message
 */
export const post = (id, message) => fake().panel.post(id, message);
