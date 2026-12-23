import { FatalError, getStepMetadata } from 'workflow';
import { lookupCustomerById, postRefund, type RefundInput } from './refund-api';

// The redeploy test changes this to tell which build ran a step.
const BUILD = 'v1';

export async function lookupCustomer({ orderId }: { orderId: string }) {
  'use step';
  return lookupCustomerById(orderId);
}

// IDEMPOTENCY picks the key that the refund API deduplicates on.
function idempotencyKey(orderId: string, stepId: string, toolCallId: string) {
  switch (process.env.IDEMPOTENCY) {
    case 'step':
      return stepId; // the same for every attempt of this step
    case 'toolcall':
      return toolCallId; // the same for every step that runs this tool call
    case 'business':
      return `refund:${orderId}`; // the same for every refund of this order
    default:
      return undefined;
  }
}

export async function issueRefund(input: RefundInput, { toolCallId }: { toolCallId: string }) {
  'use step';
  const { stepId, attempt } = getStepMetadata();
  const key = idempotencyKey(input.orderId, stepId, toolCallId);
  const res = await postRefund(input, {
    ...(key ? { 'idempotency-key': key } : {}),
    'x-step-id': stepId,
    'x-attempt': String(attempt),
    'x-build': process.env.VERCEL_DEPLOYMENT_ID ?? BUILD,
  });
  if (res.status === 422 && process.env.FATAL === '1') {
    throw new FatalError(`Refund declined: ${await res.text()}`);
  }
  if (!res.ok) throw new Error(`Refund API returned ${res.status}`);
  return res.json();
}

// AT_MOST_ONCE=1 turns retries off, so a refund that may have gone through is never sent again.
if (process.env.AT_MOST_ONCE === '1') issueRefund.maxRetries = 0;
