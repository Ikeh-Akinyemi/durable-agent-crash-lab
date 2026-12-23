// A mock payments API that counts every refund request it receives.
//
//   POST /refunds          commits a refund, honoring an Idempotency-Key header
//   GET  /customers        returns the customer behind an order
//   POST /model-calls      lets the scripted model count its calls
//   GET  /admin/state      every request so far, for the lab to read
//   POST /admin/fault      {"mode": "none" | "crash-once" | "drop-once" | "drop-always" | "decline"}
//   POST /admin/reset      clears the counts and the stored idempotency keys
//
// Faults happen after the refund commits, which is the case that duplicates money:
//   crash-once   answers with x-lab-crash: 1, and the server that called dies on receipt
//   drop-once    closes the connection instead of answering, once
//   drop-always  closes the connection instead of answering, every time
//   decline      answers 422 without committing, as an API does for an order it already refunded
import http from 'node:http';

const PORT = Number(process.env.PORT ?? 4000);

let state;
const stored = new Map();
function reset() {
  state = { refunds: [], requests: [], modelCalls: 0, lookups: 0, fault: 'none' };
  stored.clear();
}
reset();

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const body = req.method === 'POST' ? await readJson(req) : {};

  if (url.pathname === '/customers') {
    state.lookups++;
    return send(res, 200, { customerId: 'cus_1042', name: 'Ada Obi', orderId: url.searchParams.get('order') });
  }
  if (url.pathname === '/model-calls') {
    state.modelCalls++;
    return send(res, 200, {});
  }
  if (url.pathname === '/admin/state') return send(res, 200, state);
  if (url.pathname === '/admin/reset') {
    reset();
    return send(res, 200, state);
  }
  if (url.pathname === '/admin/fault') {
    state.fault = body.mode ?? 'none';
    return send(res, 200, { fault: state.fault });
  }

  if (url.pathname === '/refunds') {
    const key = req.headers['idempotency-key'];
    const request = {
      at: Date.now(),
      orderId: body.orderId,
      amount: body.amount,
      key: key ?? null,
      stepId: req.headers['x-step-id'] ?? null,
      attempt: Number(req.headers['x-attempt'] ?? 0),
      build: req.headers['x-build'] ?? null,
      outcome: 'refunded',
    };
    state.requests.push(request);

    if (state.fault === 'decline') {
      request.outcome = 'declined';
      return send(res, 422, { error: 'order_already_refunded' });
    }
    if (key && stored.has(key)) {
      // Same as Stripe: return the stored result and don't move money again.
      request.outcome = 'replayed';
      return send(res, 200, stored.get(key), { 'idempotent-replayed': 'true' });
    }

    const refund = { refundId: `re_${state.refunds.length + 1}`, orderId: body.orderId, amount: body.amount };
    state.refunds.push({ ...refund, at: request.at, stepId: request.stepId, attempt: request.attempt, build: request.build });
    if (key) stored.set(key, refund);

    if (state.fault === 'drop-always' || state.fault === 'drop-once') {
      if (state.fault === 'drop-once') state.fault = 'none';
      return req.socket.destroy();
    }
    if (state.fault === 'crash-once') {
      state.fault = 'none';
      return send(res, 200, refund, { 'x-lab-crash': '1' });
    }
    return send(res, 200, refund);
  }

  send(res, 404, { error: 'not_found' });
});

server.listen(PORT, () => console.log(`refund API listening on http://localhost:${PORT}`));
