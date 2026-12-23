import { ToolLoopAgent, isStepCount, tool, type ModelMessage } from 'ai';
import { z } from 'zod';
import { languageModel } from '@/workflows/model';
import { lookupCustomerById, postRefund, type RefundInput } from '@/workflows/refund-api';

// The plain agent has no step ID, but the business key works the same way here.
async function refund(input: RefundInput, { toolCallId }: { toolCallId: string }) {
  const key =
    process.env.IDEMPOTENCY === 'business' ? `refund:${input.orderId}`
    : process.env.IDEMPOTENCY === 'toolcall' ? toolCallId
    : undefined;
  const res = await postRefund(input, key ? { 'idempotency-key': key } : {});
  if (!res.ok) throw new Error(`Refund API returned ${res.status}`);
  return res.json();
}

const refundInput = z.object({ orderId: z.string(), amount: z.number() });

// The same agent without durable execution. Everything it knows lives in this request.
const agent = new ToolLoopAgent({
  model: languageModel(),
  instructions: 'You are a support agent for an online store. Look the customer up before you refund an order.',
  stopWhen: isStepCount(8),
  tools: {
    lookupCustomer: tool({
      description: 'Look up the customer who placed an order',
      inputSchema: z.object({ orderId: z.string() }),
      execute: ({ orderId }) => lookupCustomerById(orderId),
    }),
    issueRefund: tool({
      description: 'Refund an order of $100 or less',
      inputSchema: refundInput,
      execute: refund,
    }),
    refundWithApproval: tool({
      description: 'Refund an order above $100 once a person approves it',
      inputSchema: refundInput,
      needsApproval: true,
      execute: refund,
    }),
  },
});

// Kept low so the Vercel test can cut a response off. Only Vercel enforces it.
export const maxDuration = 15;

export async function POST(request: Request) {
  const { messages } = (await request.json()) as { messages: ModelMessage[] };
  const result = await agent.stream({ messages, abortSignal: request.signal });
  // The token usage rides on the finish chunk, where the lab reads it.
  return result.toUIMessageStreamResponse({
    messageMetadata: ({ part }) => (part.type === 'finish' ? { usage: part.totalUsage } : undefined),
  });
}
