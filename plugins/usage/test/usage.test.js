// @ts-check

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  decodeBase64Url,
  formatStatusSummary,
  parseTime,
  resetsIn,
  sanitizeStatusLine,
} from '../lib/format.js';
import {
  parseAgyOutput,
  parseClaudeOutput,
  parseCodexUsage,
  parseOpenCodeUsage,
  readClaude,
  readCodex,
  readOpenCode,
} from '../lib/providers.js';
import { createTracker } from '../lib/tracker.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('format helpers', () => {
  it('formats reset countdowns cleanly', () => {
    assert.equal(resetsIn(1000 + 3 * 86400 + 4 * 3600 + 120, 1000), '3d 4h');
    assert.equal(resetsIn(1000 + 2 * 3600 + 10 * 60, 1000), '2h 10m');
    assert.equal(resetsIn(1000 + 5 * 60, 1000), '5m');
    assert.equal(resetsIn(900, 1000), '0m');
  });

  it('parses unix seconds, milliseconds, and ISO timestamps', () => {
    assert.equal(parseTime(1700000000), 1700000000);
    assert.equal(parseTime(1700000000000), 1700000000);
    assert.equal(parseTime('2026-01-01T00:00:00Z'), 1767225600);
    assert.equal(parseTime(''), null);
  });

  it('decodes base64url JWT segments without Buffer', () => {
    const payload = Buffer.from(JSON.stringify({ email: 'dev@example.com', exp: 9999999999 }))
      .toString('base64url');
    assert.deepEqual(JSON.parse(decodeBase64Url(payload) ?? '{}'), {
      email: 'dev@example.com',
      exp: 9999999999,
    });
  });

  it('sanitizes control characters and caps status line length', () => {
    assert.equal(sanitizeStatusLine('Claude\n50%\u200b'), 'Claude 50%');
    const long = 'a'.repeat(150);
    const trimmed = sanitizeStatusLine(long);
    assert.ok(trimmed && trimmed.length === 120 && trimmed.endsWith('…'));
  });

  it('formats status summary tone and tooltip', () => {
    const ok = formatStatusSummary(
      [
        {
          provider: 'claude',
          label: 'Claude',
          email: null,
          plan: 'Max',
          windows: [{ label: '5h', percent: 42, resetsAt: 5000 }],
          status: { state: 'ok' },
          fetchedAt: 1000,
        },
      ],
      { now: 1400 },
    );
    assert.equal(ok.text, '42%');
    assert.equal(ok.tone, 'quiet');
    assert.match(ok.tooltip, /Claude 5h 42% \(1h 0m left\)/);

    const hot = formatStatusSummary(
      [
        {
          provider: 'codex',
          label: 'Codex',
          email: null,
          plan: 'Pro',
          windows: [{ label: '5h', percent: 85, resetsAt: 5000 }],
          status: { state: 'ok' },
          fetchedAt: 1000,
        },
      ],
      { now: 1400 },
    );
    assert.equal(hot.tone, 'needs');
  });
});

describe('provider parsers', () => {
  it('parses Claude stream-json control responses', () => {
    const stdout = [
      JSON.stringify({
        type: 'control_response',
        response: {
          request_id: 'initialize',
          subtype: 'success',
          response: {
            account: { email: 'user@example.com', subscriptionType: 'claude_max' },
          },
        },
      }),
      JSON.stringify({
        type: 'control_response',
        response: {
          request_id: 'usage',
          subtype: 'success',
          response: {
            rate_limits: {
              five_hour: { utilization: 34.4, resets_at: '2026-01-01T05:00:00Z' },
              seven_day: { utilization: 12.1, resets_at: 1767830400 },
              model_scoped: [{ display_name: 'Opus', utilization: 60, resets_at: 1767830400 }],
            },
          },
        },
      }),
    ].join('\n');

    const parsed = parseClaudeOutput(stdout, 1767225600);
    assert.equal(parsed.account.status.state, 'ok');
    assert.equal(parsed.account.plan, 'Max');
    assert.equal(parsed.account.email, 'user@example.com');
    assert.equal(parsed.account.windows.length, 3);
    assert.equal(parsed.account.windows[2].label, '7d · Opus');
  });

  it('parses Codex rate_limit windows', () => {
    const res = parseCodexUsage({
      rate_limit: {
        primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 2000 },
        secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: 9000 },
      },
    });
    assert.equal(res.status.state, 'ok');
    assert.deepEqual(
      res.windows.map((w) => [w.label, w.percent]),
      [
        ['5h', 25],
        ['7d', 10],
      ],
    );
  });

  it('parses Antigravity usage groups and sorts buckets', () => {
    const stdout = JSON.stringify({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            {
              name: 'Claude and GPT Models',
              buckets: [
                { window: 'weekly', remaining_fraction: 0.2, reset_time: 9000 },
                { window: '5h', remaining_fraction: 0.75, reset_time: 2000 },
              ],
            },
          ],
        },
      },
    });
    const parsed = parseAgyOutput(0, stdout, '', 1000);
    assert.equal(parsed.account.status.state, 'ok');
    assert.deepEqual(
      parsed.account.windows.map((w) => [w.label, w.percent]),
      [
        ['5h · Claude/GPT', 25],
        ['7d · Claude/GPT', 80],
      ],
    );
  });

  it('parses OpenCode Go usage windows', () => {
    const res = parseOpenCodeUsage({
      usage: {
        rolling: { status: 'ok', percent: 15, resetsAt: 2000 },
        weekly: { status: 'ok', percent: 40, resetsAt: 3000 },
        monthly: { status: 'rate-limited', percent: 100, resetsAt: 4000 },
      },
    });
    assert.equal(res.status.state, 'ok');
    assert.deepEqual(
      res.windows.map((w) => [w.label, w.percent]),
      [
        ['5h', 15],
        ['7d', 40],
        ['month', 100],
      ],
    );
  });

  it('reads Codex JWT claims and detects expired tokens', async () => {
    const payload = Buffer.from(
      JSON.stringify({
        exp: 500,
        'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' },
        'https://api.openai.com/profile': { email: 'codex@example.com' },
      }),
    ).toString('base64url');
    const authJson = JSON.stringify({ tokens: { access_token: `hdr.${payload}.sig` } });
    const answer = await readCodex(
      {
        homedir: () => '/home/tester',
        readFile: async () => authJson,
        fetch: /** @type {typeof fetch} */ (async () => {
          throw new Error('should not fetch expired token');
        }),
      },
      1000,
    );
    assert.ok(answer);
    assert.equal(answer.account.status.state, 'expired');
    assert.equal(answer.account.plan, 'pro');
    assert.equal(answer.account.email, 'codex@example.com');
  });

  it('passes USER derived from homedir when invoking claude', async () => {
    /** @type {Record<string, string> | undefined} */
    let passedEnv;
    const answer = await readClaude(
      {
        homedir: () => '/Users/tester',
        dataDir: () => '/tmp/usage-data',
        writeFile: async () => {},
        runProcess: async (_prog, _args, opts) => {
          passedEnv = opts?.env;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: 'control_response',
              response: {
                request_id: 'usage',
                subtype: 'success',
                response: {
                  subscription_type: 'team',
                  rate_limits: { five_hour: { utilization: 10, resets_at: 2000 } },
                },
              },
            }),
            stderr: '',
          };
        },
      },
      1000,
    );
    assert.deepEqual(passedEnv, { USER: 'tester' });
    assert.equal(answer?.account.status.state, 'ok');
    assert.equal(answer?.account.plan, 'Team');
  });

  it('reads OpenCode v2 OAuth credentials from opencode.db when auth.json is absent', async () => {
    const answer = await readOpenCode(
      {
        homedir: () => '/Users/tester',
        readFile: async () => {
          throw new Error('ENOENT');
        },
        runProcess: async (prog) => {
          assert.equal(prog, 'sqlite3');
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: 'oauth', access: 'tok_live', expires: 9999999999000 }),
            stderr: '',
          };
        },
        fetch: /** @type {typeof fetch} */ (async (_url, init) => {
          const auth = /** @type {Record<string, string>} */ (init?.headers)?.Authorization;
          assert.equal(auth, 'Bearer tok_live');
          return /** @type {Response} */ ({
            ok: true,
            status: 200,
            json: async () => ({
              usage: {
                rolling: { status: 'ok', percent: 5, resetsAt: 2000 },
                weekly: { status: 'ok', percent: 23, resetsAt: 3000 },
                monthly: { status: 'ok', percent: 52, resetsAt: 4000 },
              },
            }),
          });
        }),
      },
      1000,
    );
    assert.ok(answer);
    assert.equal(answer.account.status.state, 'ok');
    assert.equal(answer.account.windows[1]?.percent, 23);
  });
});

describe('tracker orchestration & manifest', () => {
  it('refreshes providers, updates status, and persists toggles', async () => {
    /** @type {Map<string, string>} */
    const store = new Map();
    /** @type {Array<{ text: string | null, opts: unknown }>} */
    const statuses = [];
    /** @type {unknown[]} */
    const posted = [];

    const tracker = createTracker({
      runProcess: async (prog) => {
        if (prog === 'agy') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: 'SUCCESS',
              command: {
                data: {
                  groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.6, reset_time: 5000 }] }],
                },
              },
            }),
            stderr: '',
          };
        }
        throw new Error('ENOENT');
      },
      readFile: async () => {
        throw new Error('ENOENT');
      },
      writeFile: async () => {},
      fetch: /** @type {typeof fetch} */ (async () => {
        throw new Error('unexpected fetch');
      }),
      homedir: () => '/home/tester',
      dataDir: () => '/tmp/usage-data',
      storage: {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => {
          store.set(k, v);
        },
      },
      setStatus: (text, opts) => {
        statuses.push({ text, opts });
      },
      post: async (_panel, msg) => {
        posted.push(msg);
      },
      log: () => {},
      now: () => 2000,
    });

    await tracker.refresh({ force: true });
    const snap = tracker.snapshot();
    assert.equal(snap.accounts.length, 1);
    assert.equal(snap.accounts[0].provider, 'agy');
    assert.equal(statuses.at(-1)?.text, '40%');
    assert.ok(posted.length >= 2);

    await tracker.handlePage({ type: 'toggle-provider', provider: 'agy', enabled: false });
    assert.equal(tracker.snapshot().accounts.length, 0);
    assert.equal(statuses.at(-1)?.text, 'No accounts');
  });

  it('declares valid kagan.json with footer panel and ui.status', () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'kagan.json'), 'utf8'));
    assert.equal(manifest.id, 'dev.kagan.usage');
    assert.equal(manifest.ui.panels[0].placement, 'footer');
    assert.equal(manifest.ui.status.command, 'open');
  });
});
