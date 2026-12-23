import { createModelCallToUIChunkTransform } from '@ai-sdk/workflow';
import { createUIMessageStreamResponse } from 'ai';
import { getRun, start } from 'workflow/api';
import { HookConflictError } from 'workflow/errors';
import { supportAgent } from '@/workflows/support-agent';

// Kept low so the Vercel test can cut a response off. Only Vercel enforces it.
export const maxDuration = 15;

export async function POST(request: Request) {
  const { messages, idempotencyKey } = await request.json();

  let runId: string;
  try {
    // With an idempotency key, a second request with the same key can't start another run.
    const run = await start(
      supportAgent,
      [messages],
      idempotencyKey ? { hook: { token: idempotencyKey, minRetention: '1 day' } } : {},
    );
    runId = run.runId;
  } catch (error) {
    if (!HookConflictError.is(error)) throw error;
    runId = error.conflictingRunId!;
  }

  return createUIMessageStreamResponse({
    stream: getRun(runId).getReadable().pipeThrough(createModelCallToUIChunkTransform()),
    headers: { 'x-workflow-run-id': runId },
  });
}
