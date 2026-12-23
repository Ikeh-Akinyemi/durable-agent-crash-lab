import { resumeHook } from 'workflow/api';

// Resumes the run that is waiting in refundAfterApproval.
export async function POST(request: Request) {
  const { orderId, approved } = await request.json();
  try {
    const { runId } = await resumeHook(`refund:${orderId}`, { approved });
    return Response.json({ runId });
  } catch (error) {
    const { name, message } = error as Error;
    return Response.json({ error: `${name}: ${message}` }, { status: 409 });
  }
}
