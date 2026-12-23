# durable-agent-crash-lab

A support agent with a refund tool, built twice with the AI SDK: once as a plain `ToolLoopAgent` and once as a durable `WorkflowAgent` on Workflow SDK 5. A lab script crashes both in the ways production agents fail and counts the refunds a mock payments API receives.

Companion code for the LogRocket article "Crash-testing a durable AI agent with Vercel's Workflow SDK 5".

## Requirements

- Node.js 22 or later
- pnpm
- Docker, for the Postgres World tests
- A Vercel account and `cloudflared`, for the tests against a deployment

## Run the lab

```sh
pnpm install
pnpm build
pnpm lab list
pnpm lab kill-refund
```

Each test starts a production build with `next start`, restarts it whenever it dies, and prints what the refund API saw: refunds made, requests received, model calls, and the number of events in the run's log.

| Test | What happens |
| --- | --- |
| `happy` | A normal run, for the baseline counts |
| `drop` | The client drops mid-answer and reconnects |
| `kill-answer` | The server dies while the answer streams |
| `kill-refund` | The refund commits, then the server dies before the step records it |
| `lost` | The refund commits, then its response is lost once |
| `lost-always` | Every refund response is lost |
| `approve-twice` | The same `needsApproval` approval is sent twice |
| `hook` | A hook approval survives a restart, two approvals race, a late one arrives |
| `resend` | The user sends the same request again |
| `insist` | The model calls the refund tool twice in one run |
| `decline` | The payments API answers 422 |
| `plain-*` | The same failures against the plain `ToolLoopAgent` |
| `matrix` | Six duplicate scenarios against each idempotency key |
| `redeploy` | Postgres only: a new build replaces the old one while a run waits |

Options:

- `--key none|step|toolcall|business` picks the idempotency key the refund step sends
- `--fatal` throws `FatalError` on a 422 instead of a retryable error
- `--at-most-once` sets `issueRefund.maxRetries = 0`
- `--start-key` passes the approval ID to `start({ hook })` so a repeated approval can't start a second run
- `--model haiku` runs on Claude Haiku 5.5 instead of the scripted model (needs `ANTHROPIC_API_KEY`)
- `--world postgres` runs on the Postgres World (needs `WORKFLOW_POSTGRES_URL`)
- `--stale <seconds>` sets `WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS`
- `--repeat <n>` runs a test several times
- `--wait <seconds>` is how long to wait for a run before reporting it as still running
- `--target <url>` runs `stream-cut`, `remote-kill-refund`, `redeploy-start` and `redeploy-finish` against a deployment

## Postgres World

```sh
docker run -d --name crashlab-pg -e POSTGRES_USER=world -e POSTGRES_PASSWORD=world -e POSTGRES_DB=world -p 5433:5432 postgres:17
export WORKFLOW_POSTGRES_URL=postgres://world:world@localhost:5433/world
pnpm exec bootstrap
pnpm lab kill-refund --world postgres --stale 30
```

## Layout

- `workflows/support-agent.ts` is the durable agent
- `workflows/steps.ts` holds the step functions and the idempotency keys
- `workflows/model.ts` holds the scripted model
- `app/api/chat` starts and streams runs, `app/api/approve` resumes hooks, `app/api/plain` is the plain agent
- `refund-api/server.mjs` is the mock payments API and its fault injection
- `lab/run.mjs` runs the tests
