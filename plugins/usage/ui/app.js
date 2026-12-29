// @ts-check

import { resetsIn } from '../lib/format.js';

/**
 * @typedef {{
 *   rev: number,
 *   now: number,
 *   loading: boolean,
 *   fetchedAt: number | null,
 *   providers: { id: string, label: string, enabled: boolean }[],
 *   accounts: import('../lib/format.js').UsageAccount[],
 * }} UsageState
 */

/** @type {UsageState} */
let state = {
  rev: -1,
  now: Math.floor(Date.now() / 1000),
  loading: true,
  fetchedAt: null,
  providers: [],
  accounts: [],
};

const updatedEl = /** @type {HTMLElement} */ (document.getElementById('usage-updated'));
const refreshBtn = /** @type {HTMLButtonElement} */ (document.getElementById('usage-refresh'));
const togglesEl = /** @type {HTMLElement} */ (document.getElementById('usage-toggles'));
const listEl = /** @type {HTMLElement} */ (document.getElementById('usage-list'));
const liveEl = /** @type {HTMLElement} */ (document.getElementById('usage-live'));

/** @param {number} unixSec */
function formatRelativeAge(unixSec) {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
  if (diff < 15) return 'Updated just now';
  if (diff < 60) return `Updated ${diff}s ago`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `Updated ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  return `Updated ${hours}h ago`;
}

/** @param {number} unixSec */
function formatAbsoluteReset(unixSec) {
  try {
    return new Date(unixSec * 1000).toLocaleString(undefined, {
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(unixSec);
  }
}

/** @param {UsageState} nextState */
function applyState(nextState) {
  if (!nextState || typeof nextState !== 'object') return;
  if (typeof nextState.rev === 'number' && nextState.rev < state.rev) return;
  state = nextState;
  render();
}

function renderHeader() {
  refreshBtn.disabled = state.loading;
  refreshBtn.textContent = state.loading ? 'Refreshing…' : 'Refresh';
  if (state.loading && !state.accounts.length) {
    updatedEl.textContent = 'Checking providers…';
  } else if (state.fetchedAt) {
    updatedEl.textContent = formatRelativeAge(state.fetchedAt);
  } else {
    updatedEl.textContent = 'Not checked yet';
  }
}

function renderToggles() {
  togglesEl.replaceChildren();
  for (const p of state.providers) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toggle-chip';
    btn.textContent = p.label;
    btn.setAttribute('aria-pressed', String(p.enabled));
    btn.title = p.enabled ? `Hide ${p.label}` : `Show ${p.label}`;
    btn.addEventListener('click', () => {
      void send({ type: 'toggle-provider', provider: p.id, enabled: !p.enabled });
    });
    togglesEl.append(btn);
  }
}

/** @param {import('../lib/format.js').UsageWindow} win @param {number} now */
function buildWindowRow(win, now) {
  const row = document.createElement('div');
  row.className = 'window-row';
  const pct = Math.round(win.percent);
  const severity = win.percent >= 95 ? 'critical' : win.percent >= 80 ? 'hot' : '';
  const resetText = win.resetsAt !== null ? `${resetsIn(win.resetsAt, now)} left` : 'no reset';
  row.title =
    win.resetsAt !== null
      ? `${win.label}: ${pct}% used · Resets ${formatAbsoluteReset(win.resetsAt)}`
      : `${win.label}: ${pct}% used`;

  const label = document.createElement('span');
  label.className = 'window-label';
  label.textContent = win.label;

  const meta = document.createElement('span');
  meta.className = 'window-meta';

  const pctEl = document.createElement('span');
  pctEl.className = severity ? `window-pct ${severity}` : 'window-pct';
  pctEl.textContent = `${pct}%`;

  const resetEl = document.createElement('span');
  resetEl.className = 'window-reset';
  resetEl.textContent = resetText;

  meta.append(pctEl, resetEl);

  const meter = document.createElement('div');
  meter.className = 'meter';
  meter.setAttribute('role', 'progressbar');
  meter.setAttribute('aria-label', win.label);
  meter.setAttribute('aria-valuemin', '0');
  meter.setAttribute('aria-valuemax', '100');
  meter.setAttribute('aria-valuenow', String(pct));

  const track = document.createElement('div');
  track.className = 'meter-track';

  const fill = document.createElement('div');
  fill.className = severity ? `meter-fill ${severity}` : 'meter-fill';
  fill.style.width = `${Math.max(0, Math.min(100, win.percent))}%`;

  if (win.percent > 0) {
    const diamond = document.createElement('span');
    diamond.className = 'meter-diamond';
    fill.append(diamond);
  }

  meter.append(track, fill);
  row.append(label, meta, meter);
  return row;
}

/** @param {import('../lib/format.js').UsageAccount} account @param {number} now */
function buildAccountCard(account, now) {
  const card = document.createElement('article');
  card.className = 'account';

  const head = document.createElement('div');
  head.className = 'account-head';

  const title = document.createElement('div');
  title.className = 'account-title';

  const name = document.createElement('span');
  name.className = 'account-name';
  name.textContent = account.label;
  title.append(name);

  if (account.plan) {
    const plan = document.createElement('span');
    plan.className = 'plan-badge';
    plan.textContent = account.plan;
    title.append(plan);
  }

  head.append(title);

  if (account.status.state === 'stale') {
    const badge = document.createElement('span');
    badge.className = 'status-badge stale';
    badge.textContent = 'Stale';
    head.append(badge);
  } else if (account.status.state === 'expired') {
    const badge = document.createElement('span');
    badge.className = 'status-badge expired';
    badge.textContent = 'Expired';
    head.append(badge);
  } else if (account.status.state === 'error') {
    const badge = document.createElement('span');
    badge.className = 'status-badge error';
    badge.textContent = 'Error';
    head.append(badge);
  }

  card.append(head);

  if (account.email) {
    const email = document.createElement('div');
    email.className = 'account-email';
    email.textContent = account.email;
    email.title = account.email;
    card.append(email);
  }

  const st = account.status;
  if (st.state === 'ok' || st.state === 'stale') {
    if (account.windows.length) {
      const windows = document.createElement('div');
      windows.className = 'windows';
      for (const win of account.windows) {
        windows.append(buildWindowRow(win, now));
      }
      card.append(windows);
    } else {
      const note = document.createElement('div');
      note.className = 'note';
      note.textContent = 'No active rate-limit windows reported.';
      card.append(note);
    }
  } else if (st.state === 'expired') {
    const note = document.createElement('div');
    note.className = 'note needs';
    note.textContent = `Sign-in expired. Re-authenticate in ${account.label} and click Refresh.`;
    card.append(note);
  } else if (st.state === 'no-limits') {
    const note = document.createElement('div');
    note.className = 'note';
    note.textContent = 'No subscription limits reported for this sign-in.';
    card.append(note);
  } else if (st.state === 'error') {
    const note = document.createElement('div');
    note.className = 'note failed';
    note.textContent = st.message;
    card.append(note);
  }

  return card;
}

function renderList() {
  listEl.replaceChildren();
  const now = Math.floor(Date.now() / 1000);

  if (!state.accounts.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    if (state.loading) {
      empty.textContent = 'Checking Claude, Codex, Antigravity, and OpenCode…';
    } else {
      empty.innerHTML =
        'No signed-in providers found.<br />Sign in with <code>claude</code>, <code>codex login</code>, <code>agy login</code>, or OpenCode, then click Refresh.';
    }
    listEl.append(empty);
    return;
  }

  for (const account of state.accounts) {
    listEl.append(buildAccountCard(account, now));
  }
}

function render() {
  renderHeader();
  renderToggles();
  renderList();
}

/** @param {Record<string, unknown>} message */
async function send(message) {
  const bridge = /** @type {{ kagan?: { request: (m: unknown) => Promise<UsageState> } }} */ (window).kagan;
  if (!bridge) return;
  try {
    const reply = await bridge.request(message);
    applyState(reply);
    if (message.type === 'refresh') {
      liveEl.textContent = 'Refreshing usage';
    }
  } catch (err) {
    updatedEl.textContent = String(err ?? 'Request failed');
  }
}

refreshBtn.addEventListener('click', () => {
  if (state.loading) return;
  void send({ type: 'refresh' });
});

window.addEventListener('kagan', (event) => {
  const detail = /** @type {CustomEvent<UsageState>} */ (event).detail;
  applyState(detail);
});

setInterval(() => {
  if (state.accounts.length || state.fetchedAt) render();
}, 30000);

render();
void send({ type: 'init' });
