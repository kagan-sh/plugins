// @ts-check

import { asText, clampPercent, decodeBase64Url, parseTime, providerLabel } from './format.js';

/** @typedef {import('./format.js').ProviderId} ProviderId */
/** @typedef {import('./format.js').UsageAccount} UsageAccount */
/** @typedef {import('./format.js').UsageStatus} UsageStatus */
/** @typedef {import('./format.js').UsageWindow} UsageWindow */
/** @typedef {{ account: UsageAccount, busy: boolean }} ProviderAnswer */

const CLAUDE_ARGS = [
  '--output-format',
  'stream-json',
  '--verbose',
  '--input-format',
  'stream-json',
  '--no-session-persistence',
  '--setting-sources=',
  '--strict-mcp-config',
  '--mcp-config',
];
const CLAUDE_TIMEOUT_MS = 20000;
const AGY_TIMEOUT_MS = 10000;
const CODEX_URL = 'https://chatgpt.com/backend-api/wham/usage';
const OPENCODE_KEY_URL = 'https://opencode.ai/zen/go/v1/usage';
const AUTH_CLAIM = 'https://api.openai.com/auth';
const PROFILE_CLAIM = 'https://api.openai.com/profile';

/**
 * @param {ProviderId} provider
 * @param {UsageStatus} status
 * @param {number} now
 * @param {boolean} [busy]
 * @returns {ProviderAnswer}
 */
function plain(provider, status, now, busy = false) {
  return {
    account: {
      provider,
      label: providerLabel(provider),
      email: null,
      plan: null,
      windows: [],
      status,
      fetchedAt: now,
    },
    busy,
  };
}

/** @param {string} message @returns {UsageStatus} */
function errorStatus(message) {
  return { state: 'error', message };
}

/** @param {unknown} err */
function isNotFoundError(err) {
  const text = String(err ?? '').toLowerCase();
  return (
    text.includes('enoent') ||
    text.includes('not found') ||
    text.includes('no such file') ||
    text.includes('cannot find') ||
    text.includes('os error 2')
  );
}

/** @param {unknown} err */
function isTimeoutError(err) {
  const text = String(err ?? '').toLowerCase();
  return text.includes('timed out') || text.includes('timeout');
}

// --- Claude ---

/** @param {string} raw */
function claudeBadge(raw) {
  const name = raw.startsWith('claude_') ? raw.slice(7) : raw;
  if (!name) return null;
  return name[0].toUpperCase() + name.slice(1);
}

/**
 * @param {Record<string, unknown>} value
 * @param {string} label
 * @returns {UsageWindow | null}
 */
function parseClaudeWindow(value, label) {
  if (!value || typeof value !== 'object') return null;
  const pct = value.utilization;
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return null;
  return {
    label,
    percent: clampPercent(pct),
    resetsAt: parseTime(value.resets_at),
  };
}

/**
 * Parse stdout from `claude --output-format stream-json ...`.
 * @param {string} stdout
 * @param {number} now
 * @returns {ProviderAnswer}
 */
export function parseClaudeOutput(stdout, now) {
  /** @type {Record<string, unknown>[]} */
  const responses = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && parsed.type === 'control_response' && parsed.response && typeof parsed.response === 'object') {
        responses.push(parsed.response);
      }
    } catch {
      // Ignore non-JSON lines from CLI output.
    }
  }

  /** @param {string} id */
  const findReply = (id) => {
    const match = responses.find((r) => r.request_id === id);
    if (!match) return { kind: 'missing', body: null };
    if (match.subtype === 'success' && match.response && typeof match.response === 'object') {
      return { kind: 'ok', body: /** @type {Record<string, unknown>} */ (match.response) };
    }
    return { kind: 'failed', body: null };
  };

  const init = findReply('initialize');
  const usage = findReply('usage');
  const accountObj =
    init.kind === 'ok' && init.body && typeof init.body.account === 'object'
      ? /** @type {Record<string, unknown> | null} */ (init.body.account)
      : null;

  if (usage.kind === 'ok' && usage.body && 'rate_limits' in usage.body) {
    const limits = usage.body.rate_limits;
    /** @type {UsageWindow[]} */
    const windows = [];
    /** @type {UsageStatus} */
    let status = { state: 'no-limits' };

    if (limits && typeof limits === 'object') {
      const map = /** @type {Record<string, unknown>} */ (limits);
      const pairs = [
        ['five_hour', '5h'],
        ['seven_day', '7d'],
      ];
      for (const [key, label] of pairs) {
        const win = parseClaudeWindow(/** @type {Record<string, unknown>} */ (map[key]), label);
        if (win) windows.push(win);
      }
      if (Array.isArray(map.model_scoped)) {
        for (const model of map.model_scoped) {
          if (!model || typeof model !== 'object') continue;
          const name = asText(/** @type {Record<string, unknown>} */ (model).display_name);
          if (!name) continue;
          const win = parseClaudeWindow(/** @type {Record<string, unknown>} */ (model), `7d · ${name}`);
          if (win) windows.push(win);
        }
      }
      if (windows.length > 0) status = { state: 'ok' };
    }

    const rawPlan =
      asText(usage.body.subscription_type) ?? (accountObj ? asText(accountObj.subscriptionType) : null);
    const plan = rawPlan ? claudeBadge(rawPlan) : null;
    const email = accountObj ? asText(accountObj.email) : null;

    return {
      account: {
        provider: 'claude',
        label: providerLabel('claude'),
        email,
        plan,
        windows,
        status,
        fetchedAt: now,
      },
      busy: false,
    };
  }

  if (usage.kind === 'failed') {
    return plain('claude', errorStatus('Claude could not report usage. Check that Claude Code is signed in.'), now);
  }
  return plain('claude', errorStatus('Claude sent an unreadable usage reply.'), now);
}

/**
 * @param {{
 *   runProcess: (program: string, args: string[], opts?: { stdin?: string, timeoutMs?: number, env?: Record<string, string> }) => Promise<{ exitCode: number, stdout: string, stderr: string }>,
 *   writeFile: (path: string, content: string) => Promise<void>,
 *   homedir?: () => string,
 *   dataDir: () => string,
 * }} deps
 * @param {number} now
 * @returns {Promise<ProviderAnswer | null>}
 */
export async function readClaude(deps, now) {
  const mcpFile = 'empty-mcp.json';
  try {
    await deps.writeFile(mcpFile, '{"mcpServers":{}}');
  } catch {
    return plain('claude', errorStatus('Could not prepare Claude Code config.'), now);
  }
  const base = deps.dataDir();
  const mcpPath = base ? `${base}/${mcpFile}` : mcpFile;
  const home = deps.homedir ? deps.homedir() : '';
  const user = home ? home.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '' : '';
  const stdin = [
    JSON.stringify({ type: 'control_request', request_id: 'initialize', request: { subtype: 'initialize' } }),
    JSON.stringify({
      type: 'control_request',
      request_id: 'usage',
      request: { subtype: 'get_usage', skip_behaviors: true },
    }),
  ].join('\n') + '\n';

  try {
    const out = await deps.runProcess('claude', [...CLAUDE_ARGS, mcpPath], {
      stdin,
      timeoutMs: CLAUDE_TIMEOUT_MS,
      ...(user ? { env: { USER: user } } : {}),
    });
    return parseClaudeOutput(out.stdout ?? '', now);
  } catch (err) {
    if (isNotFoundError(err)) return null;
    if (isTimeoutError(err)) {
      return plain('claude', errorStatus('Claude did not answer in time.'), now);
    }
    return plain('claude', errorStatus('Could not start Claude Code.'), now);
  }
}

// --- Codex ---

/**
 * Decode JWT payload claims.
 * @param {string} jwt
 * @returns {Record<string, unknown> | null}
 */
export function decodeJwtClaims(jwt) {
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  const decoded = decodeBase64Url(parts[1]);
  if (!decoded) return null;
  try {
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' ? /** @type {Record<string, unknown>} */ (parsed) : null;
  } catch {
    return null;
  }
}

/** @param {number | null} seconds */
function codexWindowLabel(seconds) {
  if (seconds === 18000) return '5h';
  if (seconds === 86400) return '1d';
  if (seconds === 604800) return '7d';
  if (seconds !== null && seconds > 0 && seconds % 3600 === 0) return `${seconds / 3600}h`;
  return 'Limit';
}

/**
 * Parse Codex usage API JSON.
 * @param {unknown} reply
 * @returns {{ status: UsageStatus, windows: UsageWindow[] }}
 */
export function parseCodexUsage(reply) {
  if (!reply || typeof reply !== 'object') {
    return { status: errorStatus('Codex sent an unreadable usage reply.'), windows: [] };
  }
  const rateLimit = /** @type {Record<string, unknown>} */ (reply).rate_limit;
  if (!rateLimit || typeof rateLimit !== 'object') {
    return { status: { state: 'no-limits' }, windows: [] };
  }
  const rl = /** @type {Record<string, unknown>} */ (rateLimit);
  /** @type {UsageWindow[]} */
  const windows = [];
  for (const key of ['primary_window', 'secondary_window']) {
    const entry = rl[key];
    if (!entry || typeof entry !== 'object') continue;
    const obj = /** @type {Record<string, unknown>} */ (entry);
    if (typeof obj.used_percent !== 'number' || !Number.isFinite(obj.used_percent)) continue;
    const secs = typeof obj.limit_window_seconds === 'number' ? Math.floor(obj.limit_window_seconds) : null;
    windows.push({
      label: codexWindowLabel(secs),
      percent: clampPercent(obj.used_percent),
      resetsAt: parseTime(obj.reset_at),
    });
  }
  return {
    status: windows.length ? { state: 'ok' } : { state: 'no-limits' },
    windows,
  };
}

/**
 * @param {{
 *   readFile: (path: string, encoding: string) => Promise<string>,
 *   fetch: typeof fetch,
 *   homedir: () => string,
 * }} deps
 * @param {number} now
 * @returns {Promise<ProviderAnswer | null>}
 */
export async function readCodex(deps, now) {
  const home = deps.homedir();
  if (!home) return null;
  let text = '';
  try {
    text = await deps.readFile(`${home}/.codex/auth.json`, 'utf8');
  } catch (err) {
    if (isNotFoundError(err)) return null;
    return plain('codex', errorStatus('Could not read the Codex sign-in.'), now);
  }

  /** @type {Record<string, unknown>} */
  let file;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') throw new Error('invalid');
    file = /** @type {Record<string, unknown>} */ (parsed);
  } catch {
    return plain('codex', errorStatus('The Codex sign-in file is not valid.'), now);
  }

  const tokens =
    file.tokens && typeof file.tokens === 'object' ? /** @type {Record<string, unknown>} */ (file.tokens) : null;
  const token = tokens ? asText(tokens.access_token) : null;
  if (!tokens || !token) {
    const status = asText(file.OPENAI_API_KEY) ? { state: 'no-limits' } : { state: 'expired' };
    return plain('codex', /** @type {UsageStatus} */ (status), now);
  }

  const idToken = asText(tokens.id_token);
  const idClaims = idToken ? decodeJwtClaims(idToken) : null;
  const accessClaims = decodeJwtClaims(token);

  /** @param {string} key */
  const authClaim = (key) => {
    for (const claims of [accessClaims, idClaims]) {
      const auth = claims?.[AUTH_CLAIM];
      if (auth && typeof auth === 'object') {
        const val = asText(/** @type {Record<string, unknown>} */ (auth)[key]);
        if (val) return val;
      }
    }
    return null;
  };

  let email = null;
  for (const claims of [idClaims, accessClaims]) {
    if (!claims) continue;
    const direct = asText(claims.email);
    if (direct) {
      email = direct;
      break;
    }
    const profile = claims[PROFILE_CLAIM];
    if (profile && typeof profile === 'object') {
      const nested = asText(/** @type {Record<string, unknown>} */ (profile).email);
      if (nested) {
        email = nested;
        break;
      }
    }
  }

  const accountId = asText(tokens.account_id) ?? authClaim('chatgpt_account_id');
  const plan = authClaim('chatgpt_plan_type');
  const expiresAt = typeof accessClaims?.exp === 'number' ? Math.floor(accessClaims.exp) : null;

  /**
   * @param {UsageWindow[]} windows
   * @param {UsageStatus} status
   * @param {boolean} [busy]
   * @returns {ProviderAnswer}
   */
  const answer = (windows, status, busy = false) => ({
    account: {
      provider: 'codex',
      label: providerLabel('codex'),
      email,
      plan,
      windows,
      status,
      fetchedAt: now,
    },
    busy,
  });

  if (expiresAt !== null && now >= expiresAt) {
    return answer([], { state: 'expired' });
  }

  /** @type {Record<string, string>} */
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  if (accountId) headers['chatgpt-account-id'] = accountId;

  try {
    const res = await deps.fetch(CODEX_URL, { method: 'GET', headers });
    if (res.status === 401 || res.status === 403) return answer([], { state: 'expired' });
    if (res.status === 429) return answer([], errorStatus('Codex rate-limited the usage request.'), true);
    if (!res.ok) return answer([], errorStatus(`Codex returned HTTP ${res.status}.`));
    const body = await res.json();
    const parsed = parseCodexUsage(body);
    return answer(parsed.windows, parsed.status);
  } catch (err) {
    if (isTimeoutError(err)) return answer([], errorStatus('Codex did not answer in time.'));
    return answer([], errorStatus('Could not reach Codex usage API.'));
  }
}

// --- Antigravity (`agy`) ---

/** @param {string} text */
function isAgyAuthError(text) {
  const lower = text.toLowerCase();
  return lower.includes('please sign in') || lower.includes('agy login') || lower.includes('unauthenticated');
}

/** @param {string} raw */
function cleanAgyDetail(raw) {
  const line = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  const stripped = line.replace(/^error:\s*/i, '').trim();
  if (!stripped || stripped.startsWith('<') || stripped.length > 160) return null;
  return stripped;
}

/** @param {string} name */
function agyGroupScope(name) {
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'claude and gpt models') return 'Claude/GPT';
  const stripped = trimmed.replace(/\s+models$/i, '').trim();
  return stripped || trimmed;
}

/** @param {string} raw */
function agyWindowKind(raw) {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'weekly' || lower === '7d' || lower === '168h') {
    return { tier: 1, span: 7, base: '7d' };
  }
  const hourMatch = /^(\d+)h$/.exec(lower);
  if (hourMatch) {
    const hours = Number(hourMatch[1]);
    return { tier: 0, span: hours, base: `${hours}h` };
  }
  return { tier: 2, span: 0, base: trimmed };
}

/**
 * Parse `agy usage --json` output.
 * @param {number} exitCode
 * @param {string} stdout
 * @param {string} stderr
 * @param {number} now
 * @returns {ProviderAnswer}
 */
export function parseAgyOutput(exitCode, stdout, stderr, now) {
  /** @type {Record<string, unknown> | null} */
  let reply = null;
  try {
    const parsed = JSON.parse(stdout);
    if (parsed && typeof parsed === 'object') reply = /** @type {Record<string, unknown>} */ (parsed);
  } catch {
    reply = null;
  }

  if (reply) {
    if (exitCode === 0 && reply.status === 'SUCCESS') {
      const command = reply.command && typeof reply.command === 'object'
        ? /** @type {Record<string, unknown>} */ (reply.command)
        : null;
      const data = command?.data && typeof command.data === 'object'
        ? /** @type {Record<string, unknown>} */ (command.data)
        : null;
      const groups = Array.isArray(data?.groups) ? data.groups : null;
      if (!groups) return plain('agy', errorStatus('Antigravity sent an unreadable usage reply.'), now);

      /** @type {UsageWindow[]} */
      const windows = [];
      for (const group of groups) {
        if (!group || typeof group !== 'object') continue;
        const g = /** @type {Record<string, unknown>} */ (group);
        const rawName = asText(g.name);
        const scope = rawName ? agyGroupScope(rawName) : null;
        if (!Array.isArray(g.buckets)) continue;
        /** @type {{ tier: number, span: number, window: UsageWindow }[]} */
        const parsedBuckets = [];
        for (const bucket of g.buckets) {
          if (!bucket || typeof bucket !== 'object') continue;
          const b = /** @type {Record<string, unknown>} */ (bucket);
          if (typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue;
          const rawWindow = asText(b.window);
          if (!rawWindow) continue;
          const kind = agyWindowKind(rawWindow);
          const label = scope ? `${kind.base} · ${scope}` : kind.base;
          parsedBuckets.push({
            tier: kind.tier,
            span: kind.span,
            window: {
              label,
              percent: clampPercent((1 - b.remaining_fraction) * 100),
              resetsAt: parseTime(b.reset_time),
            },
          });
        }
        parsedBuckets.sort((a, b) => a.tier - b.tier || a.span - b.span);
        for (const item of parsedBuckets) windows.push(item.window);
      }

      /** @type {UsageStatus} */
      const status =
        windows.length > 0
          ? { state: 'ok' }
          : groups.length === 0
            ? { state: 'no-limits' }
            : errorStatus('Antigravity sent an unreadable usage reply.');

      return {
        account: {
          provider: 'agy',
          label: providerLabel('agy'),
          email: null,
          plan: null,
          windows,
          status,
          fetchedAt: now,
        },
        busy: false,
      };
    }

    const errObj = reply.error && typeof reply.error === 'object'
      ? /** @type {Record<string, unknown>} */ (reply.error)
      : null;
    const jsonCode = errObj ? asText(errObj.code) : null;
    const jsonMessage = errObj ? asText(errObj.message) : null;
    if (
      (jsonCode && isAgyAuthError(jsonCode)) ||
      (jsonMessage && isAgyAuthError(jsonMessage)) ||
      isAgyAuthError(stderr)
    ) {
      return plain('agy', { state: 'expired' }, now);
    }
    const detail =
      (jsonMessage && cleanAgyDetail(jsonMessage)) ||
      (jsonCode && cleanAgyDetail(jsonCode)) ||
      cleanAgyDetail(stderr) ||
      'Antigravity could not report its usage.';
    return plain('agy', errorStatus(detail), now);
  }

  if (exitCode !== 0) {
    if (isAgyAuthError(stderr) || isAgyAuthError(stdout)) {
      return plain('agy', { state: 'expired' }, now);
    }
    const detail = cleanAgyDetail(stderr) || cleanAgyDetail(stdout) || 'Antigravity could not report its usage.';
    return plain('agy', errorStatus(detail), now);
  }

  return plain('agy', errorStatus('Antigravity sent an unreadable usage reply.'), now);
}

/**
 * @param {{
 *   runProcess: (program: string, args: string[], opts?: { timeoutMs?: number }) => Promise<{ exitCode: number, stdout: string, stderr: string }>,
 * }} deps
 * @param {number} now
 * @returns {Promise<ProviderAnswer | null>}
 */
export async function readAgy(deps, now) {
  try {
    const out = await deps.runProcess('agy', ['usage', '--json'], { timeoutMs: AGY_TIMEOUT_MS });
    return parseAgyOutput(out.exitCode ?? 1, out.stdout ?? '', out.stderr ?? '', now);
  } catch (err) {
    if (isNotFoundError(err)) return null;
    if (isTimeoutError(err)) {
      return plain('agy', errorStatus('Antigravity did not answer in time.'), now);
    }
    return plain('agy', errorStatus('Could not start Antigravity.'), now);
  }
}

// --- OpenCode ---

/**
 * Parse OpenCode usage JSON.
 * @param {unknown} reply
 * @returns {{ status: UsageStatus, windows: UsageWindow[] }}
 */
export function parseOpenCodeUsage(reply) {
  if (!reply || typeof reply !== 'object') {
    return { status: errorStatus('OpenCode sent an unreadable usage reply.'), windows: [] };
  }
  const usage = /** @type {Record<string, unknown>} */ (reply).usage;
  if (!usage || typeof usage !== 'object') {
    return { status: errorStatus('OpenCode sent an unreadable usage reply.'), windows: [] };
  }
  const map = /** @type {Record<string, unknown>} */ (usage);
  /** @type {UsageWindow[]} */
  const windows = [];
  const specs = [
    ['rolling', '5h'],
    ['weekly', '7d'],
    ['monthly', 'month'],
  ];
  for (const [key, label] of specs) {
    const entry = map[key];
    if (!entry || typeof entry !== 'object') {
      return { status: errorStatus('OpenCode sent an unreadable usage reply.'), windows: [] };
    }
    const obj = /** @type {Record<string, unknown>} */ (entry);
    if (obj.status !== 'ok' && obj.status !== 'rate-limited') {
      return { status: errorStatus('OpenCode sent an unreadable usage reply.'), windows: [] };
    }
    if (typeof obj.percent !== 'number' || !Number.isFinite(obj.percent)) {
      return { status: errorStatus('OpenCode sent an unreadable usage reply.'), windows: [] };
    }
    const resetsAt = parseTime(obj.resetsAt);
    if (resetsAt === null) {
      return { status: errorStatus('OpenCode sent an unreadable usage reply.'), windows: [] };
    }
    windows.push({
      label,
      percent: clampPercent(obj.percent),
      resetsAt,
    });
  }
  return { status: { state: 'ok' }, windows };
}

const OPENCODE_DB_QUERY =
  "SELECT value FROM credential WHERE integration_id IN ('opencode-go', 'opencode') ORDER BY COALESCE(active, 0) DESC, time_updated DESC LIMIT 1";

/**
 * Extract an OpenCode bearer token from either a v1 auth.json entry or v2 credential JSON.
 * @param {unknown} entry
 * @param {number} now
 * @returns {{ token: string | null, expired: boolean }}
 */
function extractOpenCodeToken(entry, now) {
  if (!entry || typeof entry !== 'object') return { token: null, expired: false };
  const obj = /** @type {Record<string, unknown>} */ (entry);
  if (obj.type === 'api') {
    return { token: asText(obj.key), expired: false };
  }
  if (obj.type === 'oauth') {
    const token = asText(obj.access);
    const expiresAt = parseTime(obj.expires);
    if (token && expiresAt !== null && now >= expiresAt) {
      return { token: null, expired: true };
    }
    return { token, expired: false };
  }
  return { token: null, expired: false };
}

/**
 * @param {{
 *   readFile: (path: string, encoding: string) => Promise<string>,
 *   runProcess?: (program: string, args: string[], opts?: { timeoutMs?: number }) => Promise<{ exitCode: number, stdout: string, stderr: string }>,
 *   fetch: typeof fetch,
 *   homedir: () => string,
 * }} deps
 * @param {number} now
 * @returns {Promise<ProviderAnswer | null>}
 */
export async function readOpenCode(deps, now) {
  const home = deps.homedir();
  if (!home) return null;

  /** @type {string | null} */
  let token = null;
  let expired = false;

  try {
    const text = await deps.readFile(`${home}/.local/share/opencode/auth.json`, 'utf8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') {
      return plain('opencode', errorStatus('Could not read the OpenCode sign-in.'), now);
    }
    const file = /** @type {Record<string, unknown>} */ (parsed);
    for (const key of ['opencode-go', 'opencode']) {
      const found = extractOpenCodeToken(file[key], now);
      if (found.token) {
        token = found.token;
        break;
      }
      if (found.expired) expired = true;
    }
  } catch (err) {
    if (!isNotFoundError(err)) {
      return plain('opencode', errorStatus('Could not read the OpenCode sign-in.'), now);
    }
  }

  if (!token && !expired && deps.runProcess) {
    try {
      const out = await deps.runProcess(
        'sqlite3',
        ['-readonly', `${home}/.local/share/opencode/opencode.db`, OPENCODE_DB_QUERY],
        { timeoutMs: 5000 },
      );
      if (out.exitCode === 0 && out.stdout) {
        const line = out.stdout.trim();
        if (line) {
          const found = extractOpenCodeToken(JSON.parse(line), now);
          token = found.token;
          expired = found.expired;
        }
      }
    } catch {
      // Fall through if sqlite3 or opencode.db is unavailable.
    }
  }

  /**
   * @param {UsageWindow[]} windows
   * @param {UsageStatus} status
   * @param {boolean} [busy]
   * @returns {ProviderAnswer}
   */
  const answer = (windows, status, busy = false) => ({
    account: {
      provider: 'opencode',
      label: providerLabel('opencode'),
      email: null,
      plan: status.state === 'no-limits' ? null : 'Go',
      windows,
      status,
      fetchedAt: now,
    },
    busy,
  });

  if (expired) return answer([], { state: 'expired' });
  if (!token) return null;

  try {
    const res = await deps.fetch(OPENCODE_KEY_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (res.status === 401 || res.status === 403) return answer([], { state: 'expired' });
    if (res.status === 429) return answer([], errorStatus('OpenCode rate-limited the usage request.'), true);
    if (!res.ok) return answer([], errorStatus(`OpenCode returned HTTP ${res.status}.`));
    const body = await res.json();
    const parsed = parseOpenCodeUsage(body);
    return answer(parsed.windows, parsed.status);
  } catch (err) {
    if (isTimeoutError(err)) return answer([], errorStatus('OpenCode did not answer in time.'));
    return answer([], errorStatus('Could not reach OpenCode usage API.'));
  }
}
