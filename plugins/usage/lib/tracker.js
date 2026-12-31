// @ts-check

import { errorMessage, formatStatusSummary, PROVIDERS } from './format.js';
import { readAgy, readClaude, readCodex, readOpenCode } from './providers.js';

/** @typedef {import('./format.js').ProviderId} ProviderId */
/** @typedef {import('./format.js').UsageAccount} UsageAccount */
/** @typedef {import('./providers.js').ProviderAnswer} ProviderAnswer */

const STORAGE_DISABLED_KEY = 'usage.disabledProviders.v1';
const STORAGE_CACHE_KEY = 'usage.cachedAccounts.v1';
const FRESH_FOR_SEC = 120;
const FLOOR_SEC = 20;
const BACKOFF_SEC = [60, 300];

/**
 * @typedef {{
 *   runProcess: (program: string, args: string[], opts?: { stdin?: string, timeoutMs?: number }) => Promise<{ exitCode: number, stdout: string, stderr: string }>,
 *   readFile: (path: string, encoding: string) => Promise<string>,
 *   writeFile: (path: string, content: string) => Promise<void>,
 *   fetch: typeof fetch,
 *   homedir: () => string,
 *   dataDir: () => string,
 *   storage: { getItem: (k: string) => string | null, setItem: (k: string, v: string) => void },
 *   setStatus: (text: string | null, opts?: { tone?: 'quiet' | 'busy' | 'needs' | 'failed', tooltip?: string }) => void,
 *   post: (panelId: string, message: unknown) => Promise<void>,
 *   log: (level: string, message: string) => void,
 *   now?: () => number,
 *   panelId?: string,
 * }} TrackerDeps
 */

/** @param {TrackerDeps} deps */
export function createTracker(deps) {
  const panelId = deps.panelId ?? 'usage';
  const nowSec = deps.now ?? (() => Math.floor(Date.now() / 1000));

  /** @type {Map<ProviderId, { account: UsageAccount, readAt: number, nextAsk: number, busyRuns: number }>} */
  const entries = new Map();
  /** @type {Set<ProviderId>} */
  const disabled = loadDisabled(deps.storage);
  let rev = 0;
  let loading = false;
  /** @type {Promise<void> | null} */
  let inFlight = null;

  for (const cached of loadCachedAccounts(deps.storage)) {
    entries.set(cached.provider, {
      account: cached,
      readAt: 0,
      nextAsk: 0,
      busyRuns: 0,
    });
  }

  /** @returns {UsageAccount[]} */
  function visibleAccounts() {
    /** @type {UsageAccount[]} */
    const out = [];
    for (const p of PROVIDERS) {
      if (disabled.has(p.id)) continue;
      const entry = entries.get(p.id);
      if (entry) out.push(entry.account);
    }
    return out;
  }

  function snapshot() {
    const now = nowSec();
    const accounts = visibleAccounts();
    return {
      type: 'state',
      rev,
      now,
      loading,
      providers: PROVIDERS.map((p) => ({
        id: p.id,
        label: p.label,
        enabled: !disabled.has(p.id),
      })),
      accounts,
      fetchedAt: accounts.reduce((max, a) => (a.fetchedAt && a.fetchedAt > max ? a.fetchedAt : max), 0) || null,
    };
  }

  function pushStatus() {
    const summary = formatStatusSummary(visibleAccounts(), { loading, now: nowSec() });
    try {
      deps.setStatus(summary.text, { tone: summary.tone, tooltip: summary.tooltip });
    } catch (err) {
      deps.log('warn', `setStatus failed: ${errorMessage(err)}`);
    }
  }

  function broadcast() {
    rev += 1;
    pushStatus();
    Promise.resolve(deps.post(panelId, snapshot())).catch(() => {});
  }

  /**
   * @param {ProviderId} provider
   * @param {number} now
   * @returns {Promise<ProviderAnswer | null>}
   */
  async function readProvider(provider, now) {
    if (provider === 'claude') return readClaude(deps, now);
    if (provider === 'codex') return readCodex(deps, now);
    if (provider === 'agy') return readAgy(deps, now);
    if (provider === 'opencode') return readOpenCode(deps, now);
    return null;
  }

  /**
   * @param {ProviderId} provider
   * @param {ProviderAnswer | null} answer
   * @param {number} started
   */
  function applyAnswer(provider, answer, started) {
    if (!answer) {
      entries.delete(provider);
      return;
    }
    const previous = entries.get(provider);
    let account = answer.account;
    if (
      account.status.state === 'error' &&
      previous &&
      (previous.account.status.state === 'ok' || previous.account.status.state === 'stale')
    ) {
      account = { ...previous.account, status: { state: 'stale' } };
    }
    const busyRuns = answer.busy ? (previous?.busyRuns ?? 0) + 1 : 0;
    const wait = answer.busy
      ? BACKOFF_SEC[Math.min(busyRuns - 1, BACKOFF_SEC.length - 1)]
      : FLOOR_SEC;
    entries.set(provider, {
      account,
      readAt: started,
      nextAsk: started + wait,
      busyRuns,
    });
  }

  /** @param {{ force?: boolean }} [opts] */
  async function refresh(opts = {}) {
    if (inFlight) {
      if (!opts.force) return inFlight;
      await inFlight;
    }
    const started = nowSec();
    const targets = PROVIDERS.map((p) => p.id).filter((id) => {
      if (disabled.has(id)) return false;
      const entry = entries.get(id);
      if (!entry) return true;
      if (opts.force) return started >= entry.nextAsk || entry.readAt === 0;
      return started >= entry.nextAsk && started - entry.readAt >= FRESH_FOR_SEC;
    });

    if (!targets.length) {
      pushStatus();
      return;
    }

    loading = true;
    broadcast();

    const run = (async () => {
      try {
        const results = await Promise.all(
          targets.map(async (provider) => {
            try {
              const answer = await readProvider(provider, started);
              return { provider, answer };
            } catch (err) {
              deps.log('warn', `${provider} usage check failed: ${errorMessage(err)}`);
              return { provider, answer: null };
            }
          }),
        );
        for (const { provider, answer } of results) {
          applyAnswer(provider, answer, started);
        }
        saveCachedAccounts(deps.storage, [...entries.values()].map((e) => e.account));
      } finally {
        loading = false;
        inFlight = null;
        broadcast();
      }
    })();

    inFlight = run;
    return run;
  }

  /** @param {ProviderId} id @param {boolean} enabled */
  function setProviderEnabled(id, enabled) {
    if (!PROVIDERS.some((p) => p.id === id)) return;
    if (enabled) disabled.delete(id);
    else disabled.add(id);
    saveDisabled(deps.storage, disabled);
    broadcast();
    if (enabled && !entries.has(id)) {
      void refresh({ force: true });
    }
  }

  /** @param {unknown} message */
  async function handlePage(message) {
    const msg = message && typeof message === 'object' ? /** @type {Record<string, unknown>} */ (message) : {};
    if (msg.type === 'init') {
      void refresh();
      return snapshot();
    }
    if (msg.type === 'refresh') {
      void refresh({ force: true });
      return snapshot();
    }
    if (msg.type === 'toggle-provider' && typeof msg.provider === 'string' && typeof msg.enabled === 'boolean') {
      setProviderEnabled(/** @type {ProviderId} */ (msg.provider), msg.enabled);
      return snapshot();
    }
    return snapshot();
  }

  pushStatus();

  return {
    snapshot,
    refresh,
    setProviderEnabled,
    handlePage,
  };
}

/** @param {{ getItem: (k: string) => string | null }} storage @returns {Set<ProviderId>} */
function loadDisabled(storage) {
  /** @type {Set<ProviderId>} */
  const set = new Set();
  try {
    const raw = storage.getItem(STORAGE_DISABLED_KEY);
    if (!raw) return set;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (PROVIDERS.some((p) => p.id === item)) set.add(/** @type {ProviderId} */ (item));
      }
    }
  } catch {
    // Ignore corrupt localStorage entries.
  }
  return set;
}

/** @param {{ setItem: (k: string, v: string) => void }} storage @param {Set<ProviderId>} disabled */
function saveDisabled(storage, disabled) {
  try {
    storage.setItem(STORAGE_DISABLED_KEY, JSON.stringify([...disabled]));
  } catch {
    // Ignore storage quota errors.
  }
}

/** @param {{ getItem: (k: string) => string | null }} storage @returns {UsageAccount[]} */
function loadCachedAccounts(storage) {
  try {
    const raw = storage.getItem(STORAGE_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (a) =>
        a &&
        typeof a === 'object' &&
        PROVIDERS.some((p) => p.id === a.provider) &&
        Array.isArray(a.windows) &&
        a.status &&
        typeof a.status.state === 'string',
    );
  } catch {
    return [];
  }
}

/** @param {{ setItem: (k: string, v: string) => void }} storage @param {UsageAccount[]} accounts */
function saveCachedAccounts(storage, accounts) {
  try {
    storage.setItem(STORAGE_CACHE_KEY, JSON.stringify(accounts));
  } catch {
    // Ignore storage quota errors.
  }
}
