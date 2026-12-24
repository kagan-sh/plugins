// @ts-check
// Catalog controller: cached registry load with stale-while-revalidate,
// program lookups, row actions, and the page protocol. Host modules are
// injected so node --test drives every path with fakes.

import { errorText } from './error.js';
import {
  REGISTRY_URL,
  agentStatus,
  parseRegistry,
  sameProgramName,
  selectDistribution,
  validateLink,
} from './registry.js';
import { validateIconUrl, validateSvgBytes } from './svg.js';
import { iconRel, isFresh, readCache, writeCache, writeIcon } from './store.js';

/** @typedef {import('./registry.js').Agent} Agent */
/** @typedef {import('./registry.js').ProgramEntry} ProgramEntry */

const PANEL = 'registry';

/**
 * Plain next-step text for the page and CLI; technical detail stays in the log.
 * @param {unknown} error
 * @param {boolean} hasCache
 * @returns {string}
 */
export function refreshErrorText(error, hasCache) {
  const status =
    error && typeof error === 'object' && typeof (/** @type {any} */ (error).status) === 'number'
      ? /** @type {any} */ (error).status
      : null;
  if (status !== null) {
    return hasCache
      ? `Could not refresh the agent list (HTTP ${status}). Press Refresh to try again.`
      : `The registry answered HTTP ${status}. Check your connection, then press Refresh.`;
  }
  const raw = errorText(error);
  if (/not valid JSON|no agents array/.test(raw)) {
    return `The registry sent an unreadable list. Press Refresh to try again.`;
  }
  return hasCache
    ? `Could not reach the agent registry. Press Refresh to try again.`
    : `Could not reach the agent registry. Check your connection, then press Refresh.`;
}

/**
 * Read a header from either a Fetch Headers object or a plain object map.
 * @param {any} headers
 * @param {string} name
 * @returns {string | null}
 */
function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const value = headers[key];
      return typeof value === 'string' ? value : null;
    }
  }
  return null;
}

/**
 * @param {{
 *   fetch: (url: string, init?: { headers?: Record<string, string> }) => Promise<{ status: number, ok: boolean, headers?: any, text: () => Promise<string>, arrayBuffer: () => Promise<ArrayBuffer> }>,
 *   fs: {
 *     readFile: (path: string, encoding: string) => Promise<string>,
 *     writeFile: (path: string, data: string | Uint8Array) => Promise<void>,
 *     mkdir: (path: string, opts: { recursive: boolean }) => Promise<unknown>,
 *   },
 *   dataDir: () => string,
 *   listPrograms: () => Promise<ProgramEntry[]>,
 *   saveProgram: (input: { name: string, line: string, acp?: boolean, icon?: string }) => Promise<void>,
 *   removeProgram: (name: string) => Promise<void>,
 *   log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void,
 *   toast: (message: string) => Promise<void>,
 *   post: (panel: string, message: unknown) => Promise<void>,
 *   openUrl: (url: string) => Promise<void>,
 *   now?: () => number,
 * }} deps
 */
export function createCatalog(deps) {
  const {
    fetch: fetchFn,
    fs,
    dataDir,
    listPrograms,
    saveProgram,
    removeProgram,
    log,
    toast,
    post,
    openUrl,
    now = () => Date.now(),
  } = deps;

  const catalog = {
    agents: /** @type {Agent[]} */ ([]),
    fetchedAt: 0,
    etag: /** @type {string | undefined} */ (undefined),
    /** null until one lookup works: the saved programs are not known, which is not "none". */
    programs: /** @type {ProgramEntry[] | null} */ (null),
    programsFailed: false,
    loading: false,
    error: '',
    errorTitle: '',
  };

  /** @type {Map<string, 'add' | 'remove'>} */
  const busy = new Map();
  /** Bumped on every notify so the page ignores a stale reply. */
  let revision = 0;
  /** @type {Promise<void> | null} */
  let inflight = null;
  let refreshQueued = false;

  function pageState() {
    return {
      type: 'state',
      rev: revision,
      agents: catalog.agents,
      fetchedAt: catalog.fetchedAt,
      programs: catalog.programs,
      programsFailed: catalog.programsFailed,
      loading: catalog.loading,
      error: catalog.error,
      errorTitle: catalog.errorTitle,
      busy: Object.fromEntries(busy),
    };
  }

  /** @param {string} title @param {string} body */
  function setError(title, body) {
    catalog.errorTitle = title;
    catalog.error = body;
  }

  function notify() {
    revision += 1;
    const message = pageState();
    /** @param {unknown} error */
    const failed = (error) => {
      const text = errorText(error);
      if (/limit|over/i.test(text)) log('error', `could not update the page: ${text}`);
      else log('debug', `page update skipped: ${text}`);
    };
    try {
      void post(PANEL, message).catch(failed);
    } catch (error) {
      log('error', `could not update the page: ${errorText(error)}`);
    }
  }

  /** Never throws: a failed lookup keeps the last known programs and marks them as failed. */
  async function syncPrograms() {
    let programs = catalog.programs;
    let failed = false;
    try {
      const listed = await listPrograms();
      programs = Array.isArray(listed) ? listed : [];
    } catch (error) {
      failed = true;
      log('warn', `could not list programs: ${errorText(error)}`);
    }
    if (
      failed === catalog.programsFailed &&
      JSON.stringify(programs) === JSON.stringify(catalog.programs)
    ) {
      return;
    }
    catalog.programs = programs;
    catalog.programsFailed = failed;
    notify();
  }

  /** @returns {ProgramEntry[]} */
  function knownPrograms() {
    if (!catalog.programs) {
      throw new Error('your saved programs are not known yet; try again');
    }
    return catalog.programs;
  }

  /**
   * Load the catalog: cache first (stale-while-revalidate), network when stale
   * or forced. Never throws; the page shows the error instead. Concurrent
   * callers share one load instead of returning early with an empty catalog.
   * @param {{ refresh?: boolean }} [options]
   */
  async function ensureCatalog(options = {}) {
    if (inflight) {
      if (options.refresh) refreshQueued = true;
      return inflight;
    }
    inflight = loadCatalog(!!options.refresh);
    try {
      await inflight;
    } finally {
      inflight = null;
      if (refreshQueued) {
        refreshQueued = false;
        await ensureCatalog({ refresh: true });
      }
    }
  }

  /** @param {boolean} refresh */
  async function loadCatalog(refresh) {
    if (catalog.agents.length > 0 && !refresh && isFresh({ fetchedAt: catalog.fetchedAt }, now())) {
      await syncPrograms();
      return;
    }
    catalog.loading = true;
    notify();
    let phase = 'cache';
    try {
      const cached = await readCache(fs, dataDir());
      // Before the agents, so no reply shows rows that change once the programs are known.
      await syncPrograms();
      const newerInMemory =
        cached !== null && catalog.agents.length > 0 && catalog.fetchedAt > cached.fetchedAt;
      if (cached && cached.agents.length > 0 && !newerInMemory) {
        catalog.agents = cached.agents;
        catalog.fetchedAt = cached.fetchedAt;
        catalog.etag = cached.etag;
        notify();
      }
      const base = newerInMemory
        ? { fetchedAt: catalog.fetchedAt, etag: catalog.etag, agents: catalog.agents }
        : cached;
      if (!refresh && isFresh(base, now())) {
        setError('', '');
        return;
      }
      phase = 'fetch';
      /** @type {Record<string, string>} */
      const headers = {};
      if (base?.etag) headers['If-None-Match'] = base.etag;
      const response = await fetchFn(REGISTRY_URL, { headers });
      if (response.status === 304 && base) {
        phase = 'save';
        catalog.agents = base.agents;
        catalog.fetchedAt = now();
        catalog.etag = base.etag;
        setError('', '');
        await writeCache(fs, dataDir(), {
          fetchedAt: catalog.fetchedAt,
          etag: catalog.etag,
          agents: base.agents,
        });
        return;
      }
      if (!response.ok) {
        const error = /** @type {Error & { status?: number }} */ (
          new Error(`registry fetch failed: HTTP ${response.status}`)
        );
        error.status = response.status;
        throw error;
      }
      phase = 'parse';
      const { agents, skipped } = parseRegistry(await response.text());
      catalog.agents = agents;
      catalog.fetchedAt = now();
      setError('', '');
      const etag = readHeader(response.headers, 'etag');
      catalog.etag = etag ?? undefined;
      phase = 'save';
      await writeCache(fs, dataDir(), {
        fetchedAt: catalog.fetchedAt,
        etag: catalog.etag,
        agents,
      });
      if (skipped.length > 0) log('warn', `skipped ${skipped.length} malformed registry entries`);
    } catch (error) {
      const hasCache = catalog.agents.length > 0;
      const raw = errorText(error);
      if (phase === 'fetch' || phase === 'parse') {
        setError(
          hasCache ? 'Showing the last list' : 'Could not load agents',
          refreshErrorText(error, hasCache),
        );
      } else if (phase === 'save') {
        setError(
          'Agent list not saved',
          `Could not save the agent cache: ${raw}. Free some disk space or check permissions, then press Refresh.`,
        );
      } else {
        setError('Could not load agents', `${raw}. Press Refresh to try again.`);
      }
      log(hasCache ? 'warn' : 'error', `registry load failed: ${raw}`);
    } finally {
      catalog.loading = false;
      notify();
    }
  }

  /**
   * The saved program an add under this name replaces, whatever its kind.
   * @param {string} name
   */
  function savedNamed(name) {
    return knownPrograms().find(
      (entry) => entry.source === 'saved' && sameProgramName(entry.label, name),
    );
  }

  /**
   * Add one agent: cache its icon when possible, then save the command line as
   * an ACP program. A bad icon never blocks the add.
   * @param {string} id
   * @param {string} [expectedLine] the line the page showed; refuse if it changed
   * @returns {Promise<string>}
   */
  async function addAgent(id, expectedLine) {
    const agent = catalog.agents.find((entry) => entry.id === id);
    if (!agent) throw new Error(`unknown agent ${id}; refresh the list first`);
    // Only a page that showed the saved line may replace it under the person's own name.
    const { savedName } = agentStatus(agent, knownPrograms());
    const name = expectedLine !== undefined && savedName ? savedName : agent.name;
    const shown = savedNamed(name);
    const picked = selectDistribution(agent);
    if (!picked.line) throw new Error(`agent ${id} has no usable distribution`);
    if (expectedLine !== undefined && picked.line !== expectedLine) {
      throw new Error(`agent ${id} changed; refresh the list and try again`);
    }
    let icon;
    if (agent.icon) {
      try {
        validateIconUrl(agent.icon);
        const response = await fetchFn(agent.icon);
        if (!response.ok) throw new Error(`icon fetch failed: HTTP ${response.status}`);
        const svg = validateSvgBytes(new Uint8Array(await response.arrayBuffer()));
        await writeIcon(fs, dataDir(), agent.id, svg);
        icon = iconRel(agent.id);
      } catch (error) {
        log('warn', `icon for ${id} skipped: ${errorText(error)}`);
      }
    }
    await syncPrograms();
    if (catalog.programsFailed) throw new Error('could not check your saved programs; try again');
    const current = savedNamed(name);
    if (current?.acp === false) {
      throw new Error(`you already saved a terminal program named ${current.label}; rename it first`);
    }
    if (current?.command !== shown?.command) {
      throw new Error('its saved command just changed; check it and try again');
    }
    if (icon) {
      await saveProgram({ name, line: picked.line, acp: true, icon });
    } else {
      await saveProgram({ name, line: picked.line, acp: true });
    }
    await syncPrograms();
    notify();
    return `Added ${agent.name} (${picked.runner}).${icon ? '' : ' No icon.'}`;
  }

  /**
   * Remove one added agent. kagan asks the person before deleting.
   * @param {string} id
   * @returns {Promise<string>}
   */
  async function removeAgent(id) {
    const programs = knownPrograms();
    const agent = catalog.agents.find((entry) => entry.id === id);
    const status = agent ? agentStatus(agent, programs) : null;
    const savedById = programs.find(
      (entry) => entry.source === 'saved' && sameProgramName(entry.label, id),
    );
    const name = status?.savedName ?? savedById?.label ?? agent?.name ?? id;
    await removeProgram(name);
    await syncPrograms();
    notify();
    return `Asked to remove ${name}.`;
  }

  /**
   * @param {string} id
   * @param {'add' | 'remove'} action
   * @param {() => Promise<unknown>} work
   */
  function runRowAction(id, action, work) {
    if (busy.has(id)) return;
    const agentName = catalog.agents.find((entry) => entry.id === id)?.name ?? id;
    busy.set(id, action);
    notify();
    void (async () => {
      try {
        await work();
      } catch (error) {
        const message = errorText(error);
        const verb = action === 'add' ? 'add' : 'remove';
        log('warn', `could not ${verb} ${id}: ${message}`);
        await Promise.resolve(toast(`Could not ${verb} ${agentName}: ${message}`)).catch(
          (toastError) => log('error', `could not show toast: ${errorText(toastError)}`),
        );
      } finally {
        busy.delete(id);
        notify();
      }
    })();
  }

  /** @param {unknown} raw */
  async function handlePage(raw) {
    const request = /** @type {{ type?: unknown, id?: unknown, url?: unknown, line?: unknown }} */ (
      raw && typeof raw === 'object' ? raw : {}
    );
    if (request.type === 'state') {
      void ensureCatalog();
      return pageState();
    }
    if (request.type === 'refresh') {
      void ensureCatalog({ refresh: true });
      return null;
    }
    if (request.type === 'add' || request.type === 'remove') {
      const id = typeof request.id === 'string' ? request.id : '';
      if (!id) throw new Error(`${request.type} needs an agent id`);
      if (request.type === 'add') {
        const line = typeof request.line === 'string' ? request.line : undefined;
        runRowAction(id, 'add', () => addAgent(id, line));
      } else {
        runRowAction(id, 'remove', () => removeAgent(id));
      }
      return null;
    }
    if (request.type === 'openUrl') {
      const url = validateLink(request.url);
      try {
        await openUrl(url);
      } catch (error) {
        await Promise.resolve(toast(`Could not open the link: ${errorText(error)}`)).catch(
          (toastError) => log('error', `could not show toast: ${errorText(toastError)}`),
        );
      }
      return null;
    }
    throw new Error(`Unknown page message ${String(request.type)}`);
  }

  return {
    ensureCatalog,
    addAgent,
    removeAgent,
    handlePage,
    pageState,
    get agents() {
      return catalog.agents;
    },
    get programs() {
      return catalog.programs;
    },
    get programsFailed() {
      return catalog.programsFailed;
    },
    get error() {
      return catalog.error;
    },
    get errorTitle() {
      return catalog.errorTitle;
    },
    get loading() {
      return catalog.loading;
    },
  };
}
