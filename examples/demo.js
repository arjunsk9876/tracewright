// Fake research agent: plan -> search -> read -> answer. No API keys needed.
// Records three runs (happy path, flaky retry, extra step) so the viewer has something to diff.
//   node examples/demo.js && node src/cli.js ui --open
import { configure, trace, llm, tool, step } from '../src/index.js';

configure({ prices: { 'demo-model': { input: 3, output: 15 } } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const model = llm(
  'chat',
  async (prompt) => {
    await sleep(60 + Math.random() * 120);
    const words = prompt.split(/\s+/).length;
    return { text: `reply to: ${prompt.slice(0, 40)}`, usage: { input_tokens: 200 + words * 4, output_tokens: 60 + words } };
  },
  { model: 'demo-model' },
);

let flaky = 0;
const search = tool('web_search', async (q) => {
  await sleep(80);
  return { hits: [`${q}: doc A`, `${q}: doc B`] };
});
const fetchPage = tool('fetch_page', async (url, { failFirst } = {}) => {
  await sleep(120);
  if (failFirst && flaky++ === 0) throw new Error(`503 from ${url}`);
  return { url, body: `contents of ${url}`.repeat(3) };
});

const research = (question, opts = {}) =>
  step('research', async () => {
    const plan = await model(`Plan how to answer: ${question}`);
    const { hits } = await search(question);
    let page;
    try {
      page = await fetchPage(hits[0], opts);
    } catch {
      page = await fetchPage(hits[1]); // retry on the second doc
    }
    if (opts.extraThought) await model(`Is this enough? ${page.body}`);
    return model(`Answer ${question} using ${page.body} and plan ${plan.text}`);
  })();

const agent = (question, opts) => trace('research-agent', () => research(question, opts), { meta: { question } });

const run = async (label, fn) => {
  const t = await fn();
  console.log(label);
  return t;
};

await run('run 1: happy path', () => agent('why is the sky blue', {}));
await run('run 2: flaky fetch + retry', () => agent('why is the sky blue', { failFirst: true }));
await run('run 3: extra reasoning step', () => agent('why is the sky blue', { extraThought: true }));
console.log('\nnow: node src/cli.js ls   |   node src/cli.js ui --open');
