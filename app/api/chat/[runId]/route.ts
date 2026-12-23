import { getRun } from 'workflow/api';

export async function GET(_request: Request, { params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  const run = getRun(runId);
  const status = await run.status;
  return Response.json({ status, result: status === 'completed' ? await run.returnValue : undefined });
}
