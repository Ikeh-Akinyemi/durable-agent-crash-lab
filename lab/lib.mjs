import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, createWriteStream } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomBytes, randomUUID } from 'node:crypto';

export { sleep };
export const ROOT = new URL('..', import.meta.url).pathname;
export const API = process.env.REFUND_API ?? 'http://localhost:4000';
export const LOCAL_DATA = `${ROOT}.next/workflow-data`;
// Every server the lab starts signs and verifies approvals with this secret, restarts included.
const TOOL_APPROVAL_SECRET = process.env.TOOL_APPROVAL_SECRET ?? randomBytes(32).toString('hex');
export const PG_URL = process.env.WORKFLOW_POSTGRES_URL ?? 'postgres://world:world@localhost:5432/world';
mkdirSync(`${ROOT}.lab`, { recursive: true });

// ---------- the refund API ----------

export const refundApi = {
  state: () => fetch(`${API}/admin/state`).then(r => r.json()),
  fault: mode => fetch(`${API}/admin/fault`, { method: 'POST', body: JSON.stringify({ mode }) }),
  reset: () => fetch(`${API}/admin/reset`, { method: 'POST' }),
};

// Starts the refund API unless one is already listening, as it is during the Vercel tests.
export async function ensureRefundApi() {
  try {
    await refundApi.state();
    return;
  } catch {}
  const child = spawn(process.execPath, [`${ROOT}refund-api/server.mjs`], { stdio: 'ignore' });
  process.on('exit', () => child.kill());
  for (let i = 0; i < 100; i++) {
    try {
      await refundApi.state();
      return;
    } catch {}
    await sleep(50);
  }
  throw new Error('The refund API did not start on port 4000');
}

// ---------- the app server ----------

export function worldEnv(world, staleSeconds) {
  if (world === 'postgres') {
    return {
      WORKFLOW_TARGET_WORLD: '@workflow/world-postgres',
      WORKFLOW_POSTGRES_URL: PG_URL,
      ...(staleSeconds ? { WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS: String(staleSeconds) } : {}),
    };
  }
  return {};
}

// Runs `next start` and restarts it whenever it dies, the way systemd or Kubernetes would.
export class AppServer {
  constructor({ dir = ROOT, env = {}, port = 3000 } = {}) {
    this.dir = dir;
    this.env = env;
    this.url = `http://localhost:${port}`;
    this.port = port;
    this.deaths = [];
    this.boots = [];
    this.log = createWriteStream(`${ROOT}.lab/server.log`, { flags: 'a' });
  }

  async start() {
    if (!this.child && (await this.listening())) {
      throw new Error(`Something is already listening on port ${this.port}. Stop it and run the test again.`);
    }
    const startedAt = Date.now();
    this.child = spawn(`${this.dir}/node_modules/.bin/next`, ['start', '-p', String(this.port)], {
      cwd: this.dir,
      env: { ...process.env, REFUND_API_URL: API, TOOL_APPROVAL_SECRET, ...this.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    this.child.stdout.pipe(this.log, { end: false });
    this.child.stderr.pipe(this.log, { end: false });
    const child = this.child;
    child.on('exit', () => {
      if (child.stopping) return;
      this.deaths.push(Date.now());
      setTimeout(() => this.start(), 300);
    });
    await this.ready();
    this.boots.push({ startedAt, readyAt: Date.now() });
  }

  async listening() {
    try {
      return (await fetch(`${this.url}/api/health`)).ok;
    } catch {
      return false;
    }
  }

  async ready() {
    for (let i = 0; i < 600; i++) {
      try {
        if ((await fetch(`${this.url}/api/health`)).ok) return;
      } catch {}
      await sleep(50);
    }
    throw new Error('The app did not start. See .lab/server.log');
  }

  // SIGKILL the whole process group. The supervisor brings it back.
  kill() {
    try {
      process.kill(-this.child.pid, 'SIGKILL');
    } catch {}
  }

  // A clean shutdown, the way a deploy stops the old build: SIGTERM, then SIGKILL after 10 seconds.
  async stop() {
    if (!this.child) return;
    const child = this.child;
    child.stopping = true;
    const exited = new Promise(resolve => (child.exitCode !== null ? resolve() : child.once('exit', resolve)));
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {}
    await Promise.race([exited, sleep(10_000)]);
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
    await sleep(300);
  }

  async waitForBoot(count) {
    for (let i = 0; i < 1200 && this.boots.length < count; i++) await sleep(50);
    await this.ready();
  }
}

// ---------- talking to the app ----------

export const userMessage = text => ({ role: 'user', content: text });
export const newId = () => randomUUID().slice(0, 8);

// POSTs and reads the UI message stream. stopAfterWords drops the connection mid-answer.
export async function post(url, body, { stopAfterWords } = {}) {
  const controller = new AbortController();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  const read = await readStream(res, controller, stopAfterWords);
  return { status: res.status, runId: res.headers.get('x-workflow-run-id'), ...read };
}

export async function readStream(res, controller = new AbortController(), stopAfterWords) {
  const chunks = [];
  let error;
  try {
    const decoder = new TextDecoder();
    let buffer = '';
    let words = 0;
    read: for await (const bytes of res.body) {
      buffer += decoder.decode(bytes, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6);
        if (data === '[DONE]') break read;
        const chunk = JSON.parse(data);
        chunks.push(chunk);
        if (chunk.type === 'text-delta' && stopAfterWords && ++words >= stopAfterWords) {
          controller.abort();
          break read;
        }
      }
    }
  } catch (e) {
    error = `${e.name}: ${e.message}`;
  }
  return {
    chunks,
    text: chunks.filter(c => c.type === 'text-delta').map(c => c.delta).join('').trim(),
    finished: chunks.some(c => c.type === 'finish'),
    error,
  };
}

export async function waitForRun(appUrl, runId, timeoutMs = Number(process.env.LAB_WAIT_SECONDS ?? 120) * 1000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const run = await (await fetch(`${appUrl}/api/chat/${runId}`)).json();
      if (['completed', 'failed', 'cancelled'].includes(run.status)) return run;
    } catch {}
    await sleep(100);
  }
  return { status: 'still running' };
}

// The history a client sends back to approve the tool call that a durable run stopped at.
export function approvalFromRun(run, approved = true) {
  const history = run.result.messages.filter(m => m.role !== 'system');
  const request = history.at(-1).content.find(p => p.type === 'tool-approval-request');
  return {
    approvalId: request.approvalId,
    messages: [...history, { role: 'tool', content: [{ type: 'tool-approval-response', approvalId: request.approvalId, approved }] }],
  };
}

// The same for the plain agent, built from its stream.
export function approvalFromStream(question, chunks, approved = true) {
  const request = chunks.find(c => c.type === 'tool-approval-request');
  const call = chunks.find(c => c.type === 'tool-input-available' && c.toolCallId === request.toolCallId);
  return {
    approvalId: request.approvalId,
    messages: [
      userMessage(question),
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: call.toolCallId, toolName: call.toolName, input: call.input },
          { type: 'tool-approval-request', approvalId: request.approvalId, toolCallId: call.toolCallId },
        ],
      },
      { role: 'tool', content: [{ type: 'tool-approval-response', approvalId: request.approvalId, approved }] },
    ],
  };
}

// ---------- reading the event log ----------

function cli(args, env) {
  const out = execFileSync(`${ROOT}node_modules/.bin/workflow`, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, WORKFLOW_LOCAL_DATA_DIR: LOCAL_DATA, NO_COLOR: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  const start = out.search(/[[{]/);
  return JSON.parse(out.slice(start));
}

// Every event counts toward Vercel's Workflow Events.
export function eventsOf(runId, world = 'local') {
  try {
    const backend = world === 'postgres' ? ['--backend', '@workflow/world-postgres'] : [];
    return cli(['inspect', 'events', '--runId', runId, '--all', '--limit', '100', '--sort', 'asc', '--json', ...backend], worldEnv(world));
  } catch (e) {
    return { error: String(e.stderr ?? e.message).slice(0, 300) };
  }
}

export function usageOf(runId) {
  try {
    return cli(['inspect', 'run', runId, '--usage', '--json']);
  } catch (e) {
    return { error: String(e.stderr ?? e.message).slice(0, 300) };
  }
}

export const cleanLocalData = () => rmSync(LOCAL_DATA, { recursive: true, force: true });
