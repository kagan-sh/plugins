// @ts-check
// Pure CLI helpers: argument parsing, the tab-aligned list table, and the
// `list|add|remove` commands over a catalog controller.

import { errorText } from './error.js';
import { agentStatus } from './registry.js';

/** @typedef {import('./registry.js').Agent} Agent */
/** @typedef {import('./registry.js').ProgramEntry} ProgramEntry */
/** @typedef {ReturnType<typeof import('./catalog.js').createCatalog>} Catalog */

/**
 * @param {string[]} argv
 * @returns {{ refresh: boolean } | { usage: string }}
 */
export function parseListArgs(argv) {
  const args = { refresh: false };
  for (const arg of argv) {
    if (arg === '--refresh') args.refresh = true;
    else return { usage: `unknown option ${arg}` };
  }
  return args;
}

/**
 * @param {Agent[]} agents
 * @param {ProgramEntry[] | null} programs null when they are not known
 * @returns {string}
 */
export function listTable(agents, programs) {
  const rows = agents.map((agent) => {
    const status = agentStatus(agent, programs ?? []);
    return `${agent.id}\t${agent.name}\t${agent.version}\t${status.runner}\t${programs ? status.status : 'unknown'}`;
  });
  return `id\tname\tversion\trunner\tstatus\n${rows.join('\n')}\n`;
}

/**
 * @param {{ kind?: unknown, command?: unknown, argv?: unknown }} job
 * @param {Catalog} catalog
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
export async function runCli(job, catalog) {
  const argv = Array.isArray(job.argv) ? job.argv.map(String) : [];
  if (job.command === 'list') {
    const args = parseListArgs(argv);
    if ('usage' in args) {
      return { exitCode: 2, stdout: '', stderr: `usage: kg acp-registry list [--refresh]\n${args.usage}\n` };
    }
    await catalog.ensureCatalog({ refresh: args.refresh });
    if (catalog.error && catalog.agents.length === 0) {
      return { exitCode: 1, stdout: '', stderr: `${catalog.error}\n` };
    }
    const warnings = catalog.error ? [catalog.error] : [];
    if (catalog.programsFailed) {
      warnings.push(
        `Could not list saved programs, so the status is ${catalog.programs ? 'the last known one' : 'unknown'}.`,
      );
    }
    return {
      exitCode: 0,
      stdout: listTable(catalog.agents, catalog.programs),
      stderr: warnings.map((line) => `${line}\n`).join(''),
    };
  }
  if (job.command === 'add') {
    if (argv.length !== 1) {
      return { exitCode: 2, stdout: '', stderr: 'usage: kg acp-registry add <agent-id>\n' };
    }
    await catalog.ensureCatalog();
    try {
      return { exitCode: 0, stdout: `${await catalog.addAgent(argv[0])}\n`, stderr: '' };
    } catch (error) {
      return { exitCode: 1, stdout: '', stderr: `${errorText(error)}\n` };
    }
  }
  if (job.command === 'remove') {
    if (argv.length !== 1) {
      return { exitCode: 2, stdout: '', stderr: 'usage: kg acp-registry remove <agent-id>\n' };
    }
    await catalog.ensureCatalog();
    try {
      return { exitCode: 0, stdout: `${await catalog.removeAgent(argv[0])}\n`, stderr: '' };
    } catch (error) {
      return { exitCode: 1, stdout: '', stderr: `${errorText(error)}\n` };
    }
  }
  return { exitCode: 2, stdout: '', stderr: `unknown command ${String(job.command)}\n` };
}
