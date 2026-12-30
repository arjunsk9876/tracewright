// A check file: agent(input) does the work, pass(answer, input) says whether the answer is good.
// The tools and the model are fakes, so this runs without API keys.
import { tool, llm } from '../src/index.js';

const wait = (ms, value) => new Promise((r) => setTimeout(() => r(value), ms));
const prices = { pro: 'The Pro plan is $20 a month.', team: 'The Team plan is $50 a month.' };

const searchDocs = tool('search_docs', (plan) => wait(40, prices[plan]));
const searchNews = tool('search_news', () => wait(120, 'Nothing new this week. '.repeat(40)));
const fetchReviews = tool('fetch_reviews', () => wait(90, 'People like it. '.repeat(40)));
const answer = llm('answer', async (...context) => ({
  text: context.find((c) => c.includes('$')) ?? 'I do not know.',
  usage: { input_tokens: Math.ceil(context.join(' ').length / 4), output_tokens: 12 },
}), { model: 'claude-sonnet-5-6' });

export const inputs = ['pro', 'team'];

export async function agent(plan) {
  const docs = await searchDocs(plan);
  const news = await searchNews(plan);
  const reviews = await fetchReviews(plan);
  return (await answer(docs, news, reviews)).text;
}

export const pass = (text, plan) => text.includes(plan === 'pro' ? '$20' : '$50');
