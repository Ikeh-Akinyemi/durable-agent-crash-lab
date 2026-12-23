import { anthropic } from '@ai-sdk/anthropic';
import { simulateReadableStream, type LanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { randomUUID } from 'node:crypto';
import { refundApiUrl } from './refund-api';

// MODEL=haiku runs the agent on Claude Haiku 5.5. Every other run uses the
// scripted model below, so each crash test repeats exactly and needs no API key.
export function languageModel(): LanguageModel {
  return process.env.MODEL === 'haiku' ? anthropic('claude-haiku-5-5') : scriptedModel();
}

// WorkflowAgent calls this inside every model step.
export async function createModel() {
  'use step';
  return languageModel();
}

const usage = {
  inputTokens: { total: 400, noCache: 400, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 60, text: 60, reasoning: undefined },
};

type Part = { type: string; toolName?: string; output?: { type: string } };
type PromptMessage = { role: string; content: string | Part[] };

// Looks the customer up, refunds the order, then answers. A message that
// contains [insist] makes the model call issueRefund a second time.
function scriptedModel() {
  return new MockLanguageModelV4({
    provider: 'scripted',
    modelId: 'scripted-support-agent',
    doStream: async ({ prompt }) => {
      const messages = prompt as PromptMessage[];
      const userText = JSON.stringify(messages.filter(m => m.role === 'user'));
      const orderId = /ORD-\d+/.exec(userText)?.[0] ?? 'ORD-1';
      const amount = Number(/\$(\d+)/.exec(userText)?.[1] ?? '40');
      const results = messages
        .filter(m => m.role === 'tool' && Array.isArray(m.content))
        .flatMap(m => m.content as Part[])
        .filter(p => p.type === 'tool-result');
      const last = results.at(-1);
      const refunds = results.filter(p => p.toolName !== 'lookupCustomer');

      // Lets the lab count model calls.
      await fetch(`${refundApiUrl()}/model-calls`, { method: 'POST' }).catch(() => {});

      let parts: unknown[];
      if (!last) {
        parts = toolCall('lookupCustomer', { orderId });
      } else if (last.toolName === 'lookupCustomer') {
        const refundTool =
          amount <= 100 ? 'issueRefund' : userText.includes('[hook]') ? 'refundWithHook' : 'refundWithApproval';
        parts = toolCall(refundTool, { orderId, amount });
      } else if (userText.includes('[insist]') && refunds.length === 1) {
        parts = toolCall('issueRefund', { orderId, amount });
      } else {
        const failed = last.output?.type !== 'json';
        const answer = failed
          ? `The refund for ${orderId} did not go through, so no money was moved. Please try again later.`
          : `Done. I refunded $${amount} for ${orderId}, and the money should reach the card in three to five days.`;
        parts = [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'answer' },
          ...answer.split(' ').map(word => ({ type: 'text-delta', id: 'answer', delta: `${word} ` })),
          { type: 'text-end', id: 'answer' },
          { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
        ];
      }

      const answering = parts.length > 3;
      return {
        stream: simulateReadableStream({
          chunks: parts as never[],
          initialDelayInMs: 50,
          // SLOW_MS stretches the answer past a function time limit in the Vercel test.
          chunkDelayInMs: answering ? Number(process.env.SLOW_MS ?? 120) : 5,
        }),
      };
    },
  });
}

function toolCall(toolName: string, input: unknown) {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'tool-call', toolCallId: `call_${randomUUID().slice(0, 8)}`, toolName, input: JSON.stringify(input) },
    { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage },
  ];
}
