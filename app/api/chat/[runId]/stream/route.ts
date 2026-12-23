import { createModelCallToUIChunkTransform } from '@ai-sdk/workflow';
import { createUIMessageStreamResponse } from 'ai';
import { getRun } from 'workflow/api';

// Reconnects a client to a run's stream. startIndex is the number of UI chunks it already has.
export async function GET(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  const uiStartIndex = Number(new URL(request.url).searchParams.get('startIndex') ?? '0');
  return createUIMessageStreamResponse({
    stream: getRun(runId).getReadable().pipeThrough(createModelCallToUIChunkTransform({ uiStartIndex })),
    headers: { 'x-workflow-run-id': runId },
  });
}
