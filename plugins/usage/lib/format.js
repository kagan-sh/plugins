// @ts-check

/** @typedef {'claude' | 'codex' | 'agy' | 'opencode'} ProviderId */

/** @typedef {{ label: string, percent: number, resetsAt: number | null }} UsageWindow */

/** @typedef {{ state: 'ok' | 'stale' | 'expired' | 'no-limits' } | { state: 'error', message: string }} UsageStatus */

/**
 * @typedef {{
 *   provider: ProviderId,
 *   label: string,
 *   email: string | null,
 *   plan: string | null,
 *   windows: UsageWindow[],
 *   status: UsageStatus,
 *   fetchedAt: number | null,
 * }} UsageAccount
 */

/** @type {readonly { id: ProviderId, label: string }[]} */
export const PROVIDERS = [
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'agy', label: 'Antigravity' },
  { id: 'opencode', label: 'OpenCode' },
];

/** @param {ProviderId} id */
export function providerLabel(id) {
  return PROVIDERS.find((p) => p.id === id)?.label ?? id;
}

/** @param {number} value */
export function clampPercent(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

/**
 * Format duration until reset: `3d 4h`, `2h 10m`, or `5m`.
 * Past resets read as `0m`.
 * @param {number} resetsAt Unix seconds
 * @param {number} now Unix seconds
 */
export function resetsIn(resetsAt, now) {
  const seconds = Math.max(0, Math.floor(resetsAt - now));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/**
 * Parse a timestamp (unix seconds, unix ms, or ISO-8601 string) into unix seconds.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return null;
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric > 1e12 ? Math.floor(numeric / 1000) : Math.floor(numeric);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  }
  return null;
}

/**
 * Extract a non-empty trimmed string.
 * @param {unknown} value
 * @returns {string | null}
 */
export function asText(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

const B64_TABLE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Pure-JS base64url decoder (no Buffer/atob dependency for QuickJS portability).
 * @param {string} input
 * @returns {string | null}
 */
export function decodeBase64Url(input) {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (!normalized || normalized.length % 4 === 1) return null;
  /** @type {number[]} */
  const bytes = [];
  for (let i = 0; i < normalized.length; i += 4) {
    const c0 = B64_TABLE.indexOf(normalized[i]);
    const c1 = B64_TABLE.indexOf(normalized[i + 1]);
    const c2 = i + 2 < normalized.length ? B64_TABLE.indexOf(normalized[i + 2]) : -1;
    const c3 = i + 3 < normalized.length ? B64_TABLE.indexOf(normalized[i + 3]) : -1;
    if (c0 < 0 || c1 < 0) return null;
    if (i + 2 < normalized.length && c2 < 0) return null;
    if (i + 3 < normalized.length && c3 < 0) return null;
    bytes.push((c0 << 2) | (c1 >> 4));
    if (c2 >= 0) bytes.push(((c1 & 0x0f) << 4) | (c2 >> 2));
    if (c3 >= 0) bytes.push(((c2 & 0x03) << 6) | c3);
  }
  try {
    return new TextDecoder().decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/**
 * Clean a single-line string for `setStatus` (no control chars, max 120 chars).
 * @param {string} raw
 * @param {number} [maxLen]
 */
export function sanitizeStatusLine(raw, maxLen = 120) {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Pick the highest-utilization window for a provider.
 * @param {UsageAccount} account
 * @returns {UsageWindow | null}
 */
export function peakWindow(account) {
  if (!account.windows.length) return null;
  let best = account.windows[0];
  for (let i = 1; i < account.windows.length; i += 1) {
    if (account.windows[i].percent > best.percent) best = account.windows[i];
  }
  return best;
}

/**
 * Format the compact activity-strip status line, tone, and tooltip.
 * @param {UsageAccount[]} accounts
 * @param {{ loading?: boolean, now: number }} opts
 * @returns {{ text: string, tone: 'quiet' | 'busy' | 'needs' | 'failed', tooltip: string }}
 */
export function formatStatusSummary(accounts, { loading = false, now }) {
  if (!accounts.length) {
    if (loading) {
      return { text: 'Checking…', tone: 'busy', tooltip: 'Checking provider usage' };
    }
    return { text: 'No accounts', tone: 'quiet', tooltip: 'Click to open Usage panel' };
  }

  /** @type {string[]} */
  const parts = [];
  /** @type {string[]} */
  const tipParts = [];
  let maxPercent = -1;
  let hasExpired = false;
  let hasError = false;
  let hasOk = false;

  for (const account of accounts) {
    const state = account.status.state;
    if (state === 'ok' || state === 'stale') {
      hasOk = true;
      const top = peakWindow(account);
      if (top) {
        const pct = Math.round(top.percent);
        if (top.percent > maxPercent) maxPercent = top.percent;
        parts.push(`${account.label} ${pct}%`);
        const left = top.resetsAt !== null ? ` (${resetsIn(top.resetsAt, now)} left)` : '';
        tipParts.push(`${account.label} ${top.label} ${pct}%${left}`);
      }
    } else if (state === 'expired') {
      hasExpired = true;
      parts.push(`${account.label} expired`);
      tipParts.push(`${account.label}: sign-in expired`);
    } else if (state === 'error') {
      hasError = true;
      tipParts.push(`${account.label}: ${account.status.message}`);
    } else if (state === 'no-limits') {
      hasOk = true;
      tipParts.push(`${account.label}: no subscription limits`);
    }
  }

  /** @type {'quiet' | 'busy' | 'needs' | 'failed'} */
  let tone = 'quiet';
  if (maxPercent >= 95 || (!hasOk && (hasError || hasExpired))) {
    tone = 'failed';
  } else if (maxPercent >= 80 || hasExpired) {
    tone = 'needs';
  }

  let text = 'No limits';
  if (maxPercent >= 0) {
    text = `${Math.round(maxPercent)}%`;
  } else if (hasExpired) {
    text = 'Expired';
  } else if (hasError && !hasOk) {
    text = 'Error';
  }
  const tooltip = sanitizeStatusLine(tipParts.join(' · ') || 'Click to open Usage') ?? 'Usage';
  return { text, tone, tooltip };
}

/** @param {unknown} err */
export function errorMessage(err) {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return String(err);
}
