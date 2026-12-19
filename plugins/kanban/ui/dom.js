// @ts-check
// Small DOM helpers shared by the board and list pages.
import { statusWord } from "../view-model.js";

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag @param {string} [className] @param {string} [text]
 * @returns {HTMLElementTagNameMap[K]}
 */
export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** @param {object} options */
export function button(options) {
  const { id, label, onClick, className = "", title, ariaLabel, disabled = false } = options;
  const node = el("button", `kagan-button ${className}`.trim());
  node.type = "button";
  if (id) node.id = id;
  node.textContent = label;
  if (title) node.title = title;
  if (ariaLabel) node.setAttribute("aria-label", ariaLabel);
  else if (title) node.setAttribute("aria-label", label);
  node.disabled = Boolean(disabled);
  if (onClick) node.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick(event);
  });
  return node;
}

/** A small, muted, left-aligned text action. @param {object} options */
export function textButton(options) {
  return button({ ...options, className: `text-action ${options.className ?? ""}`.trim() });
}

/** @param {string} label @param {string} [className] */
export function tiny(label, className = "") {
  return el("span", `tiny ${className}`.trim(), label);
}

/** @param {string} label */
export function chip(label) {
  return el("span", "kagan-chip", label);
}

/** @param {string} message @param {string} [id] */
export function warning(message, id) {
  const node = el("div", "warning-card", message);
  if (id) node.id = id;
  node.setAttribute("role", "alert");
  return node;
}

/**
 * A `.kagan-status` mark for one of the six thread statuses.
 * @param {string} status @param {string} [label]
 */
export function statusMark(status, label) {
  const node = el("span", "kagan-status");
  node.dataset.status = status;
  node.setAttribute("role", "img");
  node.setAttribute("aria-label", label ?? statusWord(status));
  return node;
}

/** @param {string} stage */
export function stageGlyph(stage) {
  const node = el("span", `stage-glyph stage-${stage}`);
  node.setAttribute("aria-hidden", "true");
  return node;
}

/** @param {Element} menu @returns {HTMLButtonElement[]} */
function enabledMenuItems(menu) {
  return [...menu.querySelectorAll(".kagan-menu-item")]
    .map((item) => /** @type {HTMLButtonElement} */ (item))
    .filter((item) => !item.disabled && item.getAttribute("aria-disabled") !== "true");
}

/**
 * Build a `.kagan-menu` with item handling and arrow/Home/End/Escape keys.
 * @param {object} options
 * @param {string} options.key
 * @param {any[]} options.items
 * @param {any} options.ui
 * @param {() => void} options.render
 * @param {string} [options.triggerId]
 * @param {string} [options.className]
 */
export function inlineMenu({ key, items, ui, render, triggerId, className = "" }) {
  const menu = el("div", `kagan-menu ${className}`.trim());
  menu.setAttribute("role", "menu");
  menu.dataset.menuKey = key;
  for (const item of items) {
    if (item.separator) {
      menu.append(el("div", "menu-separator"));
      continue;
    }
    const entry = el("button", "kagan-menu-item");
    entry.type = "button";
    entry.setAttribute("role", "menuitem");
    if (item.id) entry.id = item.id;
    entry.textContent = item.label;
    if (item.disabled) {
      entry.disabled = true;
      entry.setAttribute("aria-disabled", "true");
    }
    entry.addEventListener("click", (event) => {
      event.stopPropagation();
      if (entry.disabled) return;
      ui.menu = null;
      item.onSelect();
      render();
    });
    menu.append(entry);
  }
  menu.addEventListener("click", (event) => event.stopPropagation());
  menu.addEventListener("keydown", (event) => {
    const entries = enabledMenuItems(menu);
    if (!entries.length) return;
    const at = entries.findIndex((item) => item === document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = at < 0 ? (step > 0 ? 0 : entries.length - 1) : (at + step + entries.length) % entries.length;
      entries[next].focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      entries[event.key === "Home" ? 0 : entries.length - 1].focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      ui.menu = null;
      if (triggerId) ui.pendingFocusId = triggerId;
      render();
    }
  });
  return menu;
}

/**
 * A trigger button and its `.kagan-menu`, with arrow/Home/End/Enter/Escape keyboard handling.
 * @param {object} options
 */
export function menuControl(options) {
  const { key, id, label, title, ariaLabel, items, ui, render, className = "", menuClassName = "", trigger: existing } = options;
  const open = ui.menu === key;
  const trigger = existing ?? el("button", `kagan-button menu-trigger ${className}`.trim());
  trigger.type = "button";
  if (id) trigger.id = id;
  trigger.textContent = label;
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", String(open));
  if (title) trigger.title = title;
  if (ariaLabel) trigger.setAttribute("aria-label", ariaLabel);
  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    ui.menu = open ? null : key;
    if (!open) ui.pendingMenuFocus = key;
    else ui.pendingFocusId = id;
    render();
  });
  trigger.addEventListener("keydown", (event) => {
    if (!open && event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      ui.menu = key;
      ui.pendingMenuFocus = key;
      render();
    } else if (open && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      ui.menu = null;
      ui.pendingFocusId = id;
      render();
    }
  });
  const anchor = el("div", "menu-anchor");
  if (!existing) anchor.append(trigger);
  if (open) anchor.append(inlineMenu({ key, items, ui, render, triggerId: id, className: menuClassName }));
  return anchor;
}

/** Focus an open menu's first enabled item or the element named by pendingFocusId. @param {any} ui */
export function applyPendingFocus(ui) {
  if (ui.pendingMenuFocus) {
    const menu = Array.from(document.querySelectorAll("[data-menu-key]"), (node) => /** @type {HTMLElement} */ (node))
      .find((node) => node.dataset.menuKey === ui.pendingMenuFocus);
    ui.pendingMenuFocus = null;
    if (menu) {
      const first = enabledMenuItems(/** @type {Element} */ (menu))[0];
      if (first) { first.focus(); return; }
    }
  }
  if (ui.pendingFocusId) {
    const target = document.getElementById(ui.pendingFocusId);
    ui.pendingFocusId = null;
    if (target && typeof target.focus === "function") target.focus();
  }
}

/** @param {Element} root */
export function captureFocus(root) {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
  const saved = { id: active.id || "", selectionStart: null, selectionEnd: null };
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    saved.selectionStart = active.selectionStart;
    saved.selectionEnd = active.selectionEnd;
  }
  return saved;
}

/** @param {any} saved */
export function restoreFocus(saved) {
  if (!saved || !saved.id) return;
  const target = document.getElementById(saved.id);
  if (!target) return;
  if (typeof target.focus === "function") target.focus({ preventScroll: true });
  if (saved.selectionStart != null && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
    try { target.setSelectionRange(saved.selectionStart, saved.selectionEnd); } catch { /* some input types have no selection */ }
  }
}
