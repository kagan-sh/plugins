// @ts-check
// Pure view model for the ACP Registry page: the summary line, filter chips
// and one row per visible agent with its status, hint and actions. No DOM or
// host imports, so node --test covers every branch.

import { agentStatus, filterAgents } from './registry.js';

/** @typedef {import('./registry.js').Agent} Agent */
/** @typedef {import('./registry.js').ProgramEntry} ProgramEntry */
/** @typedef {'all' | 'installed' | 'npx' | 'uvx' | 'binary'} FilterId */

export const FILTERS = /** @type {const} */ ([
  { id: 'all', label: 'All' },
  { id: 'installed', label: 'Installed' },
  { id: 'npx', label: 'npx' },
  { id: 'uvx', label: 'uvx' },
  { id: 'binary', label: 'Binary' },
]);

/**
 * Quiet inline status pill — omitted for plain `available` rows so the list
 * stays calm and scannable.
 * @param {'built-in' | 'added' | 'update-available' | 'available'} status
 * @returns {{ label: string } | null}
 */
function statusPill(status) {
  if (status === 'available') return null;
  const label =
    status === 'built-in' ? 'Built-in' : status === 'added' ? 'Installed' : 'Update available';
  return { label };
}

/**
 * v1 installs nothing from archives; an Add button for a binary agent only
 * makes sense when its command already resolves on PATH (via programs.list).
 * @param {Agent} agent
 * @param {ProgramEntry[]} programs
 * @returns {boolean}
 */
export function binaryOnPath(agent, programs) {
  const cmd = agent.distribution?.binary?.cmd;
  if (!cmd) return false;
  const base = String(cmd).split(/[\\/]/).pop();
  if (!base) return false;
  const list = Array.isArray(programs) ? programs : [];
  return list.some(
    (entry) =>
      entry &&
      entry.installed &&
      typeof entry.command === 'string' &&
      String(entry.command).split(/[\\/]/).pop() === base,
  );
}

/**
 * @typedef {{
 *   id: string, name: string, version: string, description: string,
 *   runner: string, runs: { label: string, line: string }[], targetLine: string,
 *   binaryNote: string,
 *   status: 'built-in' | 'added' | 'update-available' | 'available',
 *   pill: { label: string } | null, hint: string, busy: boolean,
 *   meta: string, showAdd: boolean, addLabel: string, addName: string,
 *   showUpdate: boolean, updateLabel: string, updateName: string,
 *   showRemove: boolean, removeLabel: string, removeName: string,
 *   repository: string | null, repoName: string,
 *   website: string | null, websiteName: string,
 * }} RowModel
 *
 * @typedef {{
 *   summary: string, empty: string, rows: RowModel[], total: number, visible: number,
 *   installed: number, updates: number,
 *   filters: { id: FilterId, label: string, selected: boolean }[],
 * }} ViewModel
 */

/** @param {unknown} value */
function displayAuthor(value) {
  const text = String(value ?? '').trim();
  const bare = text.replace(/<[^>]*>/g, '').replace(/\S+@\S+/g, '').trim();
  if (bare) return bare;
  const match = /@([^\s@>]+)/.exec(text);
  return match ? match[1] : '';
}

/** @param {string | null} url */
function hostOf(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return parsed.host.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * @param {string} label
 * @param {string | null} line
 * @returns {{ label: string, line: string }[]}
 */
function runLine(label, line) {
  return line ? [{ label, line }] : [];
}

/**
 * @param {Agent} agent
 * @param {ReturnType<typeof agentStatus>} status
 * @param {ProgramEntry[]} programs
 * @param {Record<string, string>} busy
 * @param {boolean} known whether the saved programs are known
 * @returns {RowModel}
 */
function rowModel(agent, status, programs, busy, known) {
  const canAdd =
    known && status.line !== null && (status.runner !== 'binary' || binaryOnPath(agent, programs));
  const action = busy[agent.id];
  const adding = action === 'add';
  const removing = action === 'remove';
  let hint = '';
  if (
    (status.status === 'added' || status.status === 'update-available') &&
    status.runner !== 'binary' &&
    status.savedName &&
    !status.savedInstalled
  ) {
    const tool = status.runner === 'npx' ? 'Node.js (npx)' : 'uv (uvx)';
    hint = `Install ${tool} to run this agent.`;
  }
  const binaryNote =
    status.line === null &&
    agent.repository &&
    (status.status === 'available' || status.status === 'built-in')
      ? 'Binary distribution — install from repository'
      : '';
  const authorList = Array.isArray(agent.authors) ? agent.authors : [];
  const authors = Array.from(new Set(authorList.map(displayAuthor).filter(Boolean)));
  const signed =
    authors.length === 0
      ? ''
      : authors.length === 1
        ? `by ${authors[0]}`
        : authors.length === 2
          ? `by ${authors[0]}, ${authors[1]}`
          : `by ${authors[0]} +${authors.length - 1}`;
  const credit = [signed, typeof agent.license === 'string' ? agent.license : '']
    .filter(Boolean)
    .join(' · ');
  const website =
    typeof agent.website === 'string' && agent.website !== agent.repository
      ? agent.website
      : null;
  const newLine = status.line ?? '';
  const currentLine = status.currentLine ?? newLine;
  /** @type {{ label: string, line: string }[]} */
  let runs;
  if (!known) {
    runs = [];
  } else if (status.status === 'update-available') {
    runs = [...runLine('Runs', currentLine), ...runLine('Update to', newLine)];
  } else if (status.status === 'built-in') {
    runs = [
      ...runLine('Runs', currentLine),
      ...(newLine && newLine !== currentLine ? runLine('Add runs', newLine) : []),
    ];
  } else if (status.status === 'added') {
    runs = runLine('Runs', currentLine);
  } else {
    runs = runLine('Add runs', newLine);
  }
  const repoHost = hostOf(agent.repository);
  const siteHost = hostOf(website);
  return {
    id: agent.id,
    name: agent.name,
    version: agent.version,
    description: agent.description ?? '',
    runner: status.runner,
    runs,
    targetLine: newLine,
    binaryNote,
    status: status.status,
    pill: statusPill(status.status),
    hint,
    busy: adding || removing,
    meta: [`v${agent.version}`, status.runner, credit].filter(Boolean).join(' · '),
    showAdd: (status.status === 'available' || status.status === 'built-in') && canAdd,
    addLabel: adding ? 'Adding…' : status.status === 'built-in' ? 'Add copy' : 'Add',
    addName: adding
      ? `Adding ${agent.name}`
      : status.status === 'built-in'
        ? `Add a copy of ${agent.name}`
        : `Add ${agent.name}`,
    showUpdate: status.status === 'update-available' && status.line !== null,
    updateLabel: adding ? 'Updating…' : 'Update',
    updateName: adding ? `Updating ${agent.name}` : `Update ${agent.name}`,
    showRemove: status.status === 'added' || status.status === 'update-available',
    removeLabel: removing ? 'Removing…' : 'Remove',
    removeName: removing ? `Removing ${agent.name}` : `Remove ${agent.name}`,
    repository: agent.repository ?? null,
    repoName: `Open ${agent.name} repository${repoHost ? ` on ${repoHost}` : ''}`,
    website,
    websiteName: `Open ${agent.name} website${siteHost ? ` on ${siteHost}` : ''}`,
  };
}

/**
 * A `null` for programs means they are not known yet: no counts, commands or
 * actions, because an Add could replace a line the person saved.
 * @param {{ agents?: Agent[], programs?: ProgramEntry[] | null, query?: string,
 *   filter?: FilterId, busy?: Record<string, string> }} [input]
 * @returns {ViewModel}
 */
export function viewModel(input = {}) {
  const agents = Array.isArray(input.agents) ? input.agents : [];
  const known = input.programs !== null;
  const programs = Array.isArray(input.programs) ? input.programs : [];
  const query = typeof input.query === 'string' ? input.query : '';
  const filter = /** @type {FilterId} */ (input.filter ?? 'all');
  const busy =
    input.busy && typeof input.busy === 'object' && !Array.isArray(input.busy) ? input.busy : {};

  /** @type {Map<Agent, ReturnType<typeof agentStatus>>} */
  const statuses = new Map();
  let installed = 0;
  let updates = 0;
  for (const agent of agents) {
    const status = agentStatus(agent, programs);
    statuses.set(agent, status);
    if (status.status === 'added' || status.status === 'update-available' || status.status === 'built-in') {
      installed += 1;
    }
    if (status.status === 'update-available') updates += 1;
  }
  const visible = filterAgents(agents, query).filter((agent) => {
    if (filter === 'all') return true;
    if (filter === 'installed') {
      const status = statuses.get(agent)?.status;
      return status === 'added' || status === 'update-available' || status === 'built-in';
    }
    return statuses.get(agent)?.runner === filter;
  });
  const summary =
    agents.length === 0
      ? 'Agent Client Protocol catalog'
      : query.trim() || filter !== 'all'
        ? `Showing ${visible.length} of ${agents.length} agents`
        : !known
          ? `${agents.length} agents`
          : `${agents.length} agents · ${installed} installed${
              updates > 0 ? ` · ${updates} update${updates === 1 ? '' : 's'}` : ''
            }`;
  const empty =
    agents.length === 0
      ? 'No agents in the catalog yet. Refresh to try again.'
      : !known && filter === 'installed'
        ? 'Installed agents are not known yet. Press Refresh to try again.'
        : 'No agents match your filter.';
  return {
    summary,
    empty,
    rows: visible.map((agent) =>
      rowModel(agent, /** @type {ReturnType<typeof agentStatus>} */ (statuses.get(agent)), programs, busy, known),
    ),
    total: agents.length,
    visible: visible.length,
    installed,
    updates,
    filters: FILTERS.map((entry) => ({ ...entry, selected: filter === entry.id })),
  };
}
