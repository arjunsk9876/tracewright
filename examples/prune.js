// An agent doing more work than it needs, and tracewright proving which steps to drop. No API keys needed.
import { trace, tool, llm, prune } from '../src/index.js';

const wait = (ms, value) => new Promise((r) => setTimeout(() => r(value), ms));
const searchDocs = tool('search_docs', () => wait(40, 'The Pro plan is $20 a month.'));
const searchNews = tool('search_news', () => wait(120, 'Nothing new this week.'));
const fetchReviews = tool('fetch_reviews', () => wait(90, 'People like it.'));
const answer = llm('answer', async (...context) => context.find((c) => c.includes('$')) ?? 'I do not know.');

const agent = async () => {
  const docs = await searchDocs('pro price');
  const news = await searchNews('pro price');
  const reviews = await fetchReviews('pro');
  return answer(docs, news, reviews);
};

let run;
await trace('pricing-agent', (h) => ((run = h.id), agent()));

const { removable, saved } = await prune(agent, { run, pass: (a) => a.includes('$20') });
for (const s of removable) console.log(`not needed: step ${s.seq} ${s.name} (${s.ms}ms)`);
console.log(`\ndrop ${removable.length} steps, save ${saved.ms}ms per run`);
