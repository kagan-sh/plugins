// @ts-check
import { formatResult, helpText } from "./format.js";
import { briefCommand, listCommand, modeCommand, moveCommand, reposCommand, rulesCommand, stackCommand, ticketCommand } from "./commands.js";

export function parse(argv) {
  const args = [];
  /** @type {Record<string, any>} */
  const flags = {};
  const values = new Set(["project", "desc", "stage", "title", "persona", "prompt", "parent", "to", "query", "label", "assignee", "author", "kind", "before", "after", "by", "blocked-by", "warn-days", "wip-limit", "reason", "supervisor", "handoff-warn-ratio", "handoff-turn-end-ratio", "handoff-hard-ratio", "handoff-reserve-tokens", "handoff-scope", "handoff-role", "gates", "role-profiles", "role", "budget-tokens", "max-fix-rounds", "max-handoff-rollovers", "sha", "note", "verdict", "pr", "parent-ticket", "base", "notes", "head", "timeout-minutes", "footprint", "reconcile", "ticket"]);
  const repeatable = new Set(["footprint"]);
  const bools = new Set(["json", "wont-do", "top", "bottom", "none", "override", "send", "help"]);
  for (let ix = 0; ix < argv.length; ix++) {
    const arg = argv[ix];
    if (arg === "--") { args.push(...argv.slice(ix + 1)); break; }
    if (arg === "-h") {
      if (Object.hasOwn(flags, "help")) throw new Error("Repeated option -h");
      flags.help = true;
      continue;
    }
    if (!arg.startsWith("--")) { args.push(arg); continue; }
    const key = arg.slice(2);
    if (Object.hasOwn(flags, key) && !repeatable.has(key)) throw new Error(`Repeated option ${arg}`);
    if (bools.has(key)) flags[key] = true;
    else if (values.has(key)) {
      if (argv[ix + 1] === undefined || argv[ix + 1].startsWith("--")) throw new Error(`${arg} needs a value`);
      const value = argv[++ix];
      if (repeatable.has(key) && Object.hasOwn(flags, key)) {
        flags[key] = Array.isArray(flags[key]) ? [...flags[key], value] : [flags[key], value];
      } else flags[key] = value;
    } else throw new Error(`Unknown option ${arg}`);
  }
  return { args, flags };
}

/** One parsed command, with the project and thread references the handlers share. */
function contextOf(job, parsed) {
  const projectId = parsed.flags.project ?? job.projectId;
  return {
    flags: parsed.flags,
    args: parsed.args,
    projectId,
    ticketContext: { projectId, threadId: job.threadId },
    project() {
      if (!projectId) throw new Error("Choose --project <project-id> or run inside a project");
      return projectId;
    },
    thread(ref) {
      const named = typeof ref === "string" ? ref.trim() : ref;
      const current = typeof job.threadId === "string" ? job.threadId.trim() : job.threadId;
      if (!named && !current) throw new Error("Name a thread or pass a thread id");
      return named || current;
    },
  };
}

export async function execute(job, parsed = parse(job.argv)) {
  const rawCommand = job.command === undefined || job.command === null ? "" : String(job.command);
  const helpAlias = rawCommand === "--help" || rawCommand === "-h";
  if (parsed.flags.help === true || rawCommand === "help" || helpAlias) {
    const target = rawCommand === "help" ? String(parsed.args[0] ?? "") : helpAlias ? "" : rawCommand;
    const rest = rawCommand === "help" ? parsed.args.slice(1) : parsed.args;
    return { help: helpText(target, rest) };
  }
  const ctx = contextOf(job, parsed);
  if (job.command === "list") return listCommand(job, ctx);
  if (job.command === "brief") return briefCommand(job, ctx);
  if (job.command === "mode") return modeCommand(job, ctx);
  if (job.command === "rules") return rulesCommand(job, ctx);
  if (job.command === "move") return moveCommand(job, ctx);
  if (job.command === "repos") return reposCommand(job, ctx);
  if (job.command === "ticket") return ticketCommand(job, ctx);
  if (job.command === "stack") return stackCommand(job, ctx);
  throw new Error(`Unknown command ${job.command}`);
}

export async function cli(job) {
  try {
    const parsed = parse(job.argv);
    const result = await execute(job, parsed);
    return { exitCode: 0, stdout: formatResult(result, parsed.flags.json === true), stderr: "" };
  } catch (error) { return { exitCode: 1, stdout: "", stderr: String(error) }; }
}
