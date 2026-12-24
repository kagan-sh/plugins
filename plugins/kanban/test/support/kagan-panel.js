// @ts-check
export const state = { posts: [], fail: false };
export function reset() {
  state.posts.length = 0;
  state.fail = false;
}
export function post(panelId, message) {
  if (state.fail) return Promise.reject(new Error("panel closed"));
  state.posts.push({ panelId, message });
  return Promise.resolve();
}
export function load() { return Promise.resolve(); }
