// Applies one of the redeploy test's code changes to this checkout, for a redeploy to Vercel.
//   node lab/variant.mjs step    adds a step in front of the hook
//   node lab/variant.mjs body    changes the refund step's body
// Undo it with: git checkout -- workflows
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('..', import.meta.url).pathname;
function edit(file, from, to) {
  const path = `${root}${file}`;
  const text = readFileSync(path, 'utf8');
  if (!text.includes(from)) throw new Error(`${file} doesn't contain ${JSON.stringify(from)}. Run git checkout -- workflows first.`);
  writeFileSync(path, text.replace(from, to));
}

const variant = process.argv[2];
if (variant === 'body') {
  edit('workflows/steps.ts', "const BUILD = 'v1';", "const BUILD = 'v2';");
} else if (variant === 'step') {
  edit('workflows/steps.ts', "const BUILD = 'v1';", "const BUILD = 'v3';");
  edit('workflows/support-agent.ts', '  const hook = createHook', '  await lookupCustomer({ orderId: input.orderId });\n  const hook = createHook');
} else {
  console.error('Usage: node lab/variant.mjs body|step');
  process.exit(1);
}
console.log(`Applied the ${variant} variant. Undo it with: git checkout -- workflows`);
