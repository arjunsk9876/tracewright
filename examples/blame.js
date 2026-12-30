// An agent whose answer goes wrong, and tracewright finding which step did it. No API keys needed.
import { trace, tool, llm, blame } from '../src/index.js';

let docsAreStale = false;
const search = tool('search', async () => ['weather.md', 'pricing.md']);
const fetchPrice = tool('fetch_price', async () => (docsAreStale ? '$10 (2023)' : '$20'));
const fetchName = tool('fetch_name', async () => (docsAreStale ? 'Pro plan' : 'Pro'));
const write = llm('write', async (name, price) => `${name} costs ${price}`);

const agent = async () => {
  await search('pro plan price');
  const name = await fetchName();
  const price = await fetchPrice();
  return write(name, price);
};

const pass = (answer) => answer.includes('$20');

let good, bad;
await trace('pricing-agent', (h) => ((good = h.id), agent()));
docsAreStale = true;
await trace('pricing-agent', (h) => ((bad = h.id), agent()));

// The data is still stale while we investigate.
const report = await blame(agent, { good, bad, pass });
for (const t of report.tried) console.log(`swap step ${t.seq} ${t.name}: ${t.fixes ? 'fixes it' : 'still broken'}`);
if (report.culprit) {
  const c = report.culprit;
  console.log(`\nculprit: step ${c.seq} ${c.name}\n  bad:  ${c.bad}\n  good: ${c.good}`);
} else console.log(report.reason);
