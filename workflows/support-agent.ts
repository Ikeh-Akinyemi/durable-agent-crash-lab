import { WorkflowAgent, type ModelCallStreamPart } from '@ai-sdk/workflow';
import { isStepCount, tool, type ModelMessage } from 'ai';
import { createHook, getWritable } from 'workflow';
import { z } from 'zod';
import { createModel } from './model';
import { issueRefund, lookupCustomer } from './steps';

const refundInput = z.object({ orderId: z.string(), amount: z.number() });

// No 'use step' here: this runs in the workflow, so the run itself waits for
// the approval and keeps waiting through restarts and redeploys.
async function refundAfterApproval(input: z.infer<typeof refundInput>, { toolCallId }: { toolCallId: string }) {
  const hook = createHook<{ approved: boolean }>({ token: `refund:${input.orderId}` });
  const { approved } = await hook;
  if (!approved) return { status: 'denied' };
  return issueRefund(input, { toolCallId });
}

export async function supportAgent(messages: ModelMessage[]) {
  'use workflow';

  const agent = new WorkflowAgent({
    model: createModel,
    instructions: 'You are a support agent for an online store. Look the customer up before you refund an order.',
    // The tools never read the conversation, so it isn't stored again with every tool step.
    includeMessagesInToolExecution: false,
    experimental_toolApprovalSecret: { environmentVariable: 'TOOL_APPROVAL_SECRET' },
    tools: {
      lookupCustomer: tool({
        description: 'Look up the customer who placed an order',
        inputSchema: z.object({ orderId: z.string() }),
        execute: lookupCustomer,
      }),
      issueRefund: tool({
        description: 'Refund an order of $100 or less',
        inputSchema: refundInput,
        execute: issueRefund,
      }),
      refundWithApproval: tool({
        description: 'Refund an order above $100 once a person approves it',
        inputSchema: refundInput,
        needsApproval: true,
        execute: issueRefund,
      }),
      refundWithHook: tool({
        description: 'Refund an order above $100 once a person approves it through the approvals API',
        inputSchema: refundInput,
        execute: refundAfterApproval,
      }),
    },
  });

  const result = await agent.stream({
    messages,
    writable: getWritable<ModelCallStreamPart>(),
    // stream() has no step limit by default, and a model that keeps retrying a failed refund would loop.
    stopWhen: isStepCount(8),
  });
  return { messages: result.messages, modelCalls: result.steps.length, usage: result.totalUsage };
}
