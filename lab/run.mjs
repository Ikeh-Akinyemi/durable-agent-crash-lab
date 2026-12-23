// Runs one crash test against a production build of the app and prints what the refund API saw.
//
//   pnpm lab <test> [--key none|step|toolcall|business] [--fatal] [--at-most-once] [--start-key]
//                   [--model scripted|haiku] [--world local|postgres] [--stale <seconds>] [--repeat <n>] [--wait <seconds>]
//
// Run `pnpm lab list` to see the tests.
import { parseArgs } from 'node:util';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  AppServer, ROOT, approvalFromRun, approvalFromStream, cleanLocalData, ensureRefundApi, eventsOf, newId, post,
  readStream, refundApi, sleep, usageOf, userMessage, waitForRun, worldEnv,
} from './lib.mjs';

const { positionals, values: opt } = parseArgs({
  allowPositionals: true,
  options: {
    key: { type: 'string', default: 'none' },
    fatal: { type: 'boolean', default: false },
    'at-most-once': { type: 'boolean', default: false },
    'start-key': { type: 'boolean', default: false },
    model: { type: 'string', default: 'scripted' },
    world: { type: 'string', default: 'local' },
    stale: { type: 'string' },
    repeat: { type: 'string', default: '1' },
    wait: { type: 'string', default: '120' },
    target: { type: 'string' },
  },
});
// --target points the tests at a deployed app instead of a local `next start`.
const remote = opt.target?.replace(/\/$/, '');
// How long to wait for a run to finish before reporting it as still running.
process.env.LAB_WAIT_SECONDS = opt.wait;

const scripted = opt.model === 'scripted';
let app;

function serverEnv(key = opt.key) {
  return {
    ...worldEnv(opt.world, opt.stale),
    ...(key !== 'none' ? { IDEMPOTENCY: key } : {}),
    ...(opt.fatal ? { FATAL: '1' } : {}),
    ...(opt['at-most-once'] ? { AT_MOST_ONCE: '1' } : {}),
    ...(opt.model === 'haiku' ? { MODEL: 'haiku' } : {}),
  };
}

async function fresh(key) {
  if (remote) {
    await refundApi.reset();
    return remote;
  }
  await app?.stop();
  if (opt.world === 'local') cleanLocalData();
  await refundApi.reset();
  app = new AppServer({ env: serverEnv(key) });
  await app.start();
  return app.url;
}

const order = () => `ORD-${Math.floor(1000 + Math.random() * 9000)}`;
const seconds = ms => (ms == null || Number.isNaN(ms) ? null : Math.round(ms / 100) / 10);

// What the refund API saw, plus the run's own numbers when there is a run.
async function report(extra = {}, runIds = []) {
  const state = await refundApi.state();
  const out = {
    ...(runIds.length ? { runIds } : {}),
    refunds: state.refunds.length,
    requests: state.requests.length,
    replayed: state.requests.filter(r => r.outcome === 'replayed').length,
    ...(scripted ? { modelCalls: state.modelCalls } : {}),
    ...extra,
  };
  if (runIds.length && !remote) {
    const events = runIds.map(id => eventsOf(id, opt.world));
    out.events = events.reduce((sum, e) => sum + (Array.isArray(e) ? e.length : 0), 0);
    if (events.some(e => !Array.isArray(e))) out.eventsError = events.find(e => !Array.isArray(e)).error;
  }
  out.requestLog = state.requests.map(r =>
    [r.outcome, r.attempt ? `attempt ${r.attempt}` : null, r.key ? `key ${r.key.slice(-12)}` : null, r.build]
      .filter(Boolean).join(', '));
  return out;
}

const lastToolOutput = run =>
  run.result?.messages.filter(m => m.role === 'tool').at(-1)?.content.at(-1)?.output;

const tests = {
  async happy() {
    const url = await fresh();
    const r = await post(`${url}/api/chat`, { messages: [userMessage(`Refund $40 for ${order()} please`)] });
    const run = await waitForRun(url, r.runId);
    const usage = opt.world === 'local' ? usageOf(r.runId) : undefined;
    return report({
      status: run.status, answer: r.text, modelCalls: run.result?.modelCalls, tokens: run.result?.usage,
      dataWrittenBytes: usage?.dataWritten?.bytes, usageError: usage?.error,
    }, [r.runId]);
  },

  // The client drops mid-answer, then reconnects to the same run.
  async drop() {
    const url = await fresh();
    const first = await post(`${url}/api/chat`, { messages: [userMessage(`Refund $40 for ${order()} please`)] }, { stopAfterWords: 5 });
    await sleep(500);
    const rest = await readStream(await fetch(`${url}/api/chat/${first.runId}/stream?startIndex=${first.chunks.length}`));
    const run = await waitForRun(url, first.runId);
    const full = run.result?.messages.at(-1)?.content?.find?.(p => p.type === 'text')?.text?.trim();
    return report({ beforeDrop: first.text, afterReconnect: rest.text, joinedMatchesAnswer: `${first.text} ${rest.text}`.trim() === full, finished: rest.finished }, [first.runId]);
  },

  // The server dies while the answer streams. The client reconnects after the restart.
  async 'kill-answer'() {
    const url = await fresh();
    const first = await post(`${url}/api/chat`, { messages: [userMessage(`Refund $40 for ${order()} please`)] }, { stopAfterWords: 5 });
    const boots = app.boots.length;
    app.kill();
    await app.waitForBoot(boots + 1);
    const rest = await readStream(await fetch(`${url}/api/chat/${first.runId}/stream?startIndex=${first.chunks.length}`));
    const run = await waitForRun(url, first.runId);
    return report({
      status: run.status, beforeKill: first.text, afterRestart: rest.text,
      resetStep: rest.chunks.some(c => c.type === 'reset-step'), finished: rest.finished,
    }, [first.runId]);
  },

  // The refund commits, then the server dies before the step records it.
  async 'kill-refund'() {
    const url = await fresh();
    await refundApi.fault('crash-once');
    const boots = app.boots.length;
    const r = await post(`${url}/api/chat`, { messages: [userMessage(`Refund $40 for ${order()} please`)] });
    await app.waitForBoot(boots + 1);
    const run = await waitForRun(url, r.runId);
    const state = await refundApi.state();
    const [crash, boot] = [app.deaths[0], app.boots[boots]];
    const retry = state.requests[1]?.at;
    return report({
      status: run.status, answer: run.result?.messages.at(-1)?.content?.find?.(p => p.type === 'text')?.text?.trim(),
      toolResult: lastToolOutput(run), secondsFromCrashToRetry: seconds(retry - crash), secondsFromBootToRetry: seconds(retry - boot?.readyAt),
    }, [r.runId]);
  },

  // The refund commits, then the response is lost once.
  async lost() {
    const url = await fresh();
    await refundApi.fault('drop-once');
    const r = await post(`${url}/api/chat`, { messages: [userMessage(`Refund $40 for ${order()} please`)] });
    const run = await waitForRun(url, r.runId);
    const { requests } = await refundApi.state();
    return report({ status: run.status, answer: r.text, secondsBetweenRequests: seconds(requests[1]?.at - requests[0].at), ...durableModelCalls(run) }, [r.runId]);
  },

  // Every response is lost, so every attempt commits and none succeeds.
  async 'lost-always'() {
    const url = await fresh();
    await refundApi.fault('drop-always');
    const r = await post(`${url}/api/chat`, { messages: [userMessage(`Refund $40 for ${order()} please`)] });
    const run = await waitForRun(url, r.runId);
    const { requests } = await refundApi.state();
    return report({
      status: run.status, answer: r.text, toolResult: lastToolOutput(run),
      secondsAfterFirst: requests.map(q => seconds(q.at - requests[0].at)), ...durableModelCalls(run),
    }, [r.runId]);
  },

  // needsApproval: the client sends the same approval twice, as a double click or a retried request does.
  async 'approve-twice'() {
    const url = await fresh();
    const first = await post(`${url}/api/chat`, { messages: [userMessage(`Refund $250 for ${order()} please`)] });
    const firstRun = await waitForRun(url, first.runId);
    const { approvalId, messages } = approvalFromRun(firstRun);
    const body = { messages, ...(opt['start-key'] ? { idempotencyKey: `approval:${approvalId}` } : {}) };
    const [a, b] = await Promise.all([post(`${url}/api/chat`, body), post(`${url}/api/chat`, body)]);
    const runs = [...new Set([a.runId, b.runId])];
    const statuses = await Promise.all(runs.map(id => waitForRun(url, id).then(x => x.status)));
    return report({ firstRunStatus: firstRun.status, approvalRuns: runs.length, approvalRunStatuses: statuses }, [first.runId, ...runs]);
  },

  // A hook keeps the run waiting. The server restarts while it waits, then two approvals race and a late one arrives.
  async hook() {
    const url = await fresh();
    const orderId = order();
    const pending = post(`${url}/api/chat`, { messages: [userMessage(`[hook] Refund $250 for ${orderId} please`)] });
    for (let i = 0; i < 200 && (await refundApi.state()).modelCalls < 2; i++) await sleep(50);
    await sleep(1000);
    const boots = app.boots.length;
    app.kill();
    const { runId } = await pending;
    await app.waitForBoot(boots + 1);
    const whileWaiting = (await (await fetch(`${url}/api/chat/${runId}`)).json()).status;
    const approve = () =>
      fetch(`${url}/api/approve`, { method: 'POST', body: JSON.stringify({ orderId, approved: true }) }).then(async res => `${res.status} ${await res.text()}`);
    const approvedAt = Date.now();
    const [a, b] = await Promise.all([approve(), approve()]);
    const run = await waitForRun(url, runId);
    const late = await approve();
    const { refunds } = await refundApi.state();
    return report({
      statusAfterRestart: whileWaiting, approvals: [a, b], lateApproval: late, status: run.status,
      secondsFromApprovalToRefund: seconds(refunds[0]?.at - approvedAt),
    }, [runId]);
  },

  // The user sends the same request again, which starts a second run.
  async resend() {
    const url = await fresh();
    const text = `Refund $40 for ${order()} please`;
    const a = await post(`${url}/api/chat`, { messages: [userMessage(text)] });
    await waitForRun(url, a.runId);
    const b = await post(`${url}/api/chat`, { messages: [userMessage(text)] });
    await waitForRun(url, b.runId);
    return report({}, [a.runId, b.runId]);
  },

  // The model calls the refund tool a second time in the same run.
  async insist() {
    const url = await fresh();
    const r = await post(`${url}/api/chat`, { messages: [userMessage(`[insist] Refund $40 for ${order()} please`)] });
    const run = await waitForRun(url, r.runId);
    return report({ status: run.status }, [r.runId]);
  },

  // The payments API refuses the refund with a 422.
  async decline() {
    const url = await fresh();
    await refundApi.fault('decline');
    const r = await post(`${url}/api/chat`, { messages: [userMessage(`Refund $40 for ${order()} please`)] });
    const run = await waitForRun(url, r.runId);
    const { requests } = await refundApi.state();
    return report({ status: run.status, toolResult: lastToolOutput(run), secondsFromFirstToLastRequest: seconds(requests.at(-1).at - requests[0].at) }, [r.runId]);
  },

  async 'plain-drop'() {
    const url = await fresh();
    const text = `Refund $40 for ${order()} please`;
    const first = await post(`${url}/api/plain`, { messages: [userMessage(text)] }, { stopAfterWords: 5 });
    await sleep(500);
    const again = await post(`${url}/api/plain`, { messages: [userMessage(text)] });
    return report({ beforeDrop: first.text, afterResend: again.text, ...plainModelCalls(first, again) });
  },

  async 'plain-kill-answer'() {
    const url = await fresh();
    const text = `Refund $40 for ${order()} please`;
    const first = await post(`${url}/api/plain`, { messages: [userMessage(text)] }, { stopAfterWords: 5 });
    const boots = app.boots.length;
    app.kill();
    await app.waitForBoot(boots + 1);
    const again = await post(`${url}/api/plain`, { messages: [userMessage(text)] });
    return report({ beforeKill: first.text, afterResend: again.text, ...plainModelCalls(first, again) });
  },

  async 'plain-kill'() {
    const url = await fresh();
    const text = `Refund $40 for ${order()} please`;
    await refundApi.fault('crash-once');
    const boots = app.boots.length;
    const first = await post(`${url}/api/plain`, { messages: [userMessage(text)] });
    await app.waitForBoot(boots + 1);
    const again = await post(`${url}/api/plain`, { messages: [userMessage(text)] });
    return report({ firstFinished: first.finished, afterResend: again.text, ...plainModelCalls(first, again) });
  },

  async 'plain-lost'() {
    const url = await fresh();
    await refundApi.fault('drop-once');
    const r = await post(`${url}/api/plain`, { messages: [userMessage(`Refund $40 for ${order()} please`)] });
    return report({ answer: r.text, ...plainModelCalls(r) });
  },

  async 'plain-lost-always'() {
    const url = await fresh();
    await refundApi.fault('drop-always');
    const r = await post(`${url}/api/plain`, { messages: [userMessage(`Refund $40 for ${order()} please`)] });
    return report({ answer: r.text, ...plainModelCalls(r) });
  },

  async 'plain-approve-twice'() {
    const url = await fresh();
    const question = `Refund $250 for ${order()} please`;
    const first = await post(`${url}/api/plain`, { messages: [userMessage(question)] });
    const { messages } = approvalFromStream(question, first.chunks);
    const [a, b] = await Promise.all([post(`${url}/api/plain`, { messages }), post(`${url}/api/plain`, { messages })]);
    return report({ answers: [a.text, b.text] });
  },

  // Postgres only. A run waits on its hook while a new build replaces the old one.
  async redeploy() {
    if (opt.world !== 'postgres') throw new Error('Run the redeploy test with --world postgres');
    const results = {};
    for (const variant of ['body', 'step']) {
      for (const pinned of [false, true]) {
        results[`${variant}, ${pinned ? 'pinned' : 'unpinned'}`] = await redeployCase(variant, pinned);
      }
    }
    results['needsApproval, unpinned'] = await redeployApprovalCase();
    return results;
  },
};

// A real model doesn't report to the refund API, so its numbers come from the run's result.
function durableModelCalls(run) {
  return scripted ? {} : { modelCalls: run.result?.modelCalls, tokens: run.result?.usage };
}

function plainModelCalls(...responses) {
  const steps = responses.reduce((n, r) => n + r.chunks.filter(c => c.type === 'start-step').length, 0);
  const tokens = responses.map(r => r.chunks.find(c => c.type === 'finish')?.messageMetadata?.usage).filter(Boolean);
  return scripted ? {} : { modelCalls: steps, tokens };
}

// ---------- redeploy ----------

const variants = {
  // A changed step body.
  body: dir => edit(`${dir}/workflows/steps.ts`, "const BUILD = 'v1';", "const BUILD = 'v2';"),
  // A new step in front of the hook, which changes the order of the run's steps.
  step: dir => {
    edit(`${dir}/workflows/steps.ts`, "const BUILD = 'v1';", "const BUILD = 'v3';");
    edit(`${dir}/workflows/support-agent.ts`, "  const hook = createHook", "  await lookupCustomer({ orderId: input.orderId });\n  const hook = createHook");
  },
};

function edit(file, from, to) {
  const text = readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${file} doesn't contain ${from}`);
  writeFileSync(file, text.replace(from, to));
}

function buildVariant(name) {
  // Inside the repo, so node_modules can be hard-linked on the same filesystem.
  const dir = `${ROOT}.lab/variants/${name}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const f of ['app', 'workflows', 'instrumentation.ts', 'next.config.ts', 'tsconfig.json', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    cpSync(`${ROOT}${f}`, `${dir}/${f}`, { recursive: true, filter: src => !src.includes('.well-known') });
  }
  try {
    execFileSync('cp', ['-al', `${ROOT}node_modules`, `${dir}/node_modules`], { stdio: 'ignore' });
  } catch {
    rmSync(`${dir}/node_modules`, { recursive: true, force: true });
    execFileSync('cp', ['-a', `${ROOT}node_modules`, `${dir}/node_modules`]);
  }
  variants[name](dir);
  console.error(`building the ${name} variant in ${dir}`);
  execFileSync(`${dir}/node_modules/.bin/next`, ['build'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

const builtVariants = {};

async function redeployCase(variant, pinned) {
  const dir = (builtVariants[variant] ??= buildVariant(variant));
  const pin = id => (pinned ? { WORKFLOW_POSTGRES_DEPLOYMENT_ID: id } : {});
  await app?.stop();
  await refundApi.reset();
  app = new AppServer({ env: { ...serverEnv(), ...pin('build-1') } });
  await app.start();
  const orderId = order();
  const pending = post(`${app.url}/api/chat`, { messages: [userMessage(`[hook] Refund $250 for ${orderId} please`)] });
  for (let i = 0; i < 200 && (await refundApi.state()).modelCalls < 2; i++) await sleep(50);
  await sleep(1000);
  await app.stop();
  const { runId } = await pending;

  app = new AppServer({ dir, env: { ...serverEnv(), ...pin('build-2') } });
  await app.start();
  const res = await fetch(`${app.url}/api/approve`, { method: 'POST', body: JSON.stringify({ orderId, approved: true }) });
  const approval = `${res.status} ${await res.text()}`;
  const onNewBuild = await waitForRun(app.url, runId, pinned ? 10_000 : 90_000);
  const out = { approval, statusOnNewBuild: onNewBuild.status, refundsOnNewBuild: (await refundApi.state()).refunds.map(r => r.build) };
  if (pinned) {
    await app.stop();
    app = new AppServer({ env: { ...serverEnv(), ...pin('build-1') } });
    await app.start();
    const back = await waitForRun(app.url, runId, 90_000);
    out.statusAfterOldBuildReturns = back.status;
    out.refundsAfterOldBuildReturns = (await refundApi.state()).refunds.map(r => r.build);
  }
  out.events = eventsOf(runId, 'postgres').map?.(e => e.eventType ?? e.type).join(' ');
  return out;
}

async function redeployApprovalCase() {
  const dir = (builtVariants.step ??= buildVariant('step'));
  await app?.stop();
  await refundApi.reset();
  app = new AppServer({ env: serverEnv() });
  await app.start();
  const first = await post(`${app.url}/api/chat`, { messages: [userMessage(`Refund $250 for ${order()} please`)] });
  const { messages } = approvalFromRun(await waitForRun(app.url, first.runId));
  await app.stop();
  app = new AppServer({ dir, env: serverEnv() });
  await app.start();
  const second = await post(`${app.url}/api/chat`, { messages });
  const run = await waitForRun(app.url, second.runId);
  return { approvalRunStatus: run.status, refunds: (await refundApi.state()).refunds.map(r => r.build) };
}

// ---------- deployed app (--target) ----------

const needsTarget = () => {
  if (!remote) throw new Error('This test runs against a deployment. Pass --target https://your-app.vercel.app');
};
const readSeconds = async (fn) => {
  const startedAt = Date.now();
  const out = await fn();
  return { ...out, seconds: seconds(Date.now() - startedAt) };
};

// The function's time limit cuts both agents off mid-answer. Deploy with SLOW_MS=1000 first.
tests['stream-cut'] = async () => {
  needsTarget();
  const url = await fresh();
  const text = `Refund $40 for ${order()} please`;
  const plain = await readSeconds(() => post(`${url}/api/plain`, { messages: [userMessage(text)] }));
  const plainResend = await post(`${url}/api/plain`, { messages: [userMessage(text)] });
  const plainState = await refundApi.state();

  await refundApi.reset();
  const durable = await readSeconds(() => post(`${url}/api/chat`, { messages: [userMessage(`Refund $40 for ${order()} please`)] }));
  const rest = await readStream(await fetch(`${url}/api/chat/${durable.runId}/stream?startIndex=${durable.chunks.length}`));
  const run = await waitForRun(url, durable.runId);
  return report({
    plain: {
      secondsUntilCut: plain.seconds, finished: plain.finished, answerBeforeCut: plain.text,
      resendFinished: plainResend.finished, refundsAfterResend: plainState.refunds.length,
    },
    durable: {
      runId: durable.runId, secondsUntilCut: durable.seconds, finished: durable.finished, answerBeforeCut: durable.text,
      afterReconnect: rest.text, reconnectFinished: rest.finished, status: run.status,
    },
  });
};

// The refund commits, then the function instance kills itself before the step records the result.
tests['remote-kill-refund'] = async () => {
  needsTarget();
  const url = await fresh();
  await refundApi.fault('crash-once');
  const r = await post(`${url}/api/chat`, { messages: [userMessage(`Refund $40 for ${order()} please`)] });
  const run = await waitForRun(url, r.runId);
  const { requests } = await refundApi.state();
  return report({
    runIds: [r.runId], status: run.status, clientError: r.error,
    secondsFromFirstRequestToRetry: seconds(requests[1]?.at - requests[0]?.at),
    answer: run.result?.messages.at(-1)?.content?.find?.(p => p.type === 'text')?.text?.trim(),
  });
};

// Starts a hook run and a needsApproval run on the current deployment and leaves both waiting.
tests['redeploy-start'] = async () => {
  needsTarget();
  const url = await fresh();
  const orderId = order();
  // The run keeps going without the client, so only the run ID is needed from this response.
  const res = await fetch(`${url}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [userMessage(`[hook] Refund $250 for ${orderId} please`)] }),
  });
  const hookRunId = res.headers.get('x-workflow-run-id');
  await res.body.cancel();
  for (let i = 0; i < 600 && (await refundApi.state()).modelCalls < 2; i++) await sleep(100);
  await sleep(2000);

  const first = await post(`${url}/api/chat`, { messages: [userMessage(`Refund $250 for ${order()} please`)] });
  const firstRun = await waitForRun(url, first.runId);
  const { messages } = approvalFromRun(firstRun);
  writeFileSync(`${ROOT}.lab/redeploy.json`, JSON.stringify({ orderId, hookRunId, approvalMessages: messages }, null, 2));
  const hookRunStatus = (await (await fetch(`${url}/api/chat/${hookRunId}`)).json()).status;
  return { savedTo: '.lab/redeploy.json', hookRunId, hookRunStatus, needsApprovalRunId: first.runId, needsApprovalRunStatus: firstRun.status };
};

// Sends both approvals to whatever deployment now serves the domain, and reports which build paid.
tests['redeploy-finish'] = async () => {
  needsTarget();
  const url = remote;
  const saved = JSON.parse(readFileSync(`${ROOT}.lab/redeploy.json`, 'utf8'));
  const res = await fetch(`${url}/api/approve`, { method: 'POST', body: JSON.stringify({ orderId: saved.orderId, approved: true }) });
  const approval = `${res.status} ${await res.text()}`;
  const hookRun = await waitForRun(url, saved.hookRunId);
  const second = await post(`${url}/api/chat`, { messages: saved.approvalMessages });
  const approvalRun = await waitForRun(url, second.runId);
  const { refunds } = await refundApi.state();
  return {
    hookApproval: approval, hookRunStatus: hookRun.status, needsApprovalSecondRun: second.runId, needsApprovalRunStatus: approvalRun.status,
    refunds: refunds.map(r => ({ orderId: r.orderId, build: r.build })),
  };
};

// ---------- matrix ----------

tests.matrix = async () => {
  const rows = ['kill-refund', 'lost', 'lost-always', 'approve-twice', 'resend', 'insist'];
  const keys = ['none', 'step', 'toolcall', 'business'];
  const table = {};
  for (const name of rows) {
    table[name] = {};
    for (const key of keys) {
      opt.key = key;
      const r = await tests[name]();
      table[name][key] = `${r.refunds} refund${r.refunds === 1 ? '' : 's'} / ${r.requests} req`;
    }
  }
  opt.key = 'none';
  console.table(table);
  return 'printed above';
};

// ---------- main ----------

const name = positionals[0];
if (!name || name === 'list' || !tests[name]) {
  console.log(`Tests: ${Object.keys(tests).join(', ')}`);
  process.exit(name && name !== 'list' ? 1 : 0);
}

if (remote) {
  try {
    await refundApi.state();
  } catch {
    console.error('Start the refund API first with `pnpm refund-api`, in its own terminal behind the tunnel.');
    process.exit(1);
  }
} else {
  await ensureRefundApi();
}
const label = [name, opt.key !== 'none' && `key=${opt.key}`, opt.fatal && 'fatal', opt['at-most-once'] && 'at-most-once',
  opt['start-key'] && 'start-key', opt.model !== 'scripted' && opt.model, opt.world !== 'local' && opt.world,
  opt.stale && `stale=${opt.stale}s`, remote && `on ${remote}`].filter(Boolean).join(' ');
try {
  for (let i = 0; i < Number(opt.repeat); i++) {
    const result = await tests[name]();
    console.log(`\n## ${label}${Number(opt.repeat) > 1 ? ` (run ${i + 1})` : ''}`);
    console.log(JSON.stringify(result, null, 2));
  }
} finally {
  await app?.stop();
}
process.exit(0);
