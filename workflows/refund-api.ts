export type RefundInput = { orderId: string; amount: number };

export const refundApiUrl = () => process.env.REFUND_API_URL ?? 'http://localhost:4000';

export async function lookupCustomerById(orderId: string) {
  const res = await fetch(`${refundApiUrl()}/customers?order=${orderId}`);
  return res.json();
}

export async function postRefund(input: RefundInput, headers: Record<string, string>) {
  const res = await fetch(`${refundApiUrl()}/refunds`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(input),
  });
  // Crash tests only. The refund API sets this header after the refund has
  // committed, and the process dies before it can record the result.
  if (res.headers.get('x-lab-crash') === '1') process.kill(process.pid, 'SIGKILL');
  return res;
}
