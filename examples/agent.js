// A check file: agent(input) does the work, pass(answer, input) says whether the answer is good.
// The tools and the model are fakes, so this runs without API keys and spends nothing.
import { tool, wrap } from '../src/index.js';

const wait = (ms, value) => new Promise((r) => setTimeout(() => r(value), ms));
const filler = (n) => Array.from({ length: n }, (_, i) => `Paragraph ${i + 1} is about something else entirely.\n`).join('');

const searchDocs = tool('search_docs', () =>
  wait(40, `${filler(30)}The Pro plan is $20 a month.\nThe Team plan is $50 a month.\n${filler(30)}`));
const searchNews = tool('search_news', () => wait(120, filler(20)));
const fetchReviews = tool('fetch_reviews', () => wait(90, filler(20)));

// Stands in for `new Anthropic()`. The small model can sort questions but is vague about prices.
const fakeAnthropic = {
  messages: {
    async create({ model, messages }) {
      const prompt = messages[0].content;
      let text;
      if (prompt.startsWith('Which plan')) text = prompt.includes('Pro') ? 'Pro' : 'Team';
      else {
        const plan = prompt.match(/^Price of (\w+)/)?.[1];
        const price = prompt.match(new RegExp(`The ${plan} plan is (\\$\\d+)`))?.[1];
        text = !price ? 'I do not know.' : model.includes('haiku') ? 'It is fairly cheap.' : `${plan} costs ${price} a month.`;
      }
      return { content: [{ type: 'text', text }], usage: { input_tokens: Math.ceil(prompt.length / 4), output_tokens: Math.ceil(text.length / 4) } };
    },
  },
};
const client = wrap(fakeAnthropic);
const ask = async (content) =>
  (await client.messages.create({ model: 'claude-sonnet-5-6', max_tokens: 200, messages: [{ role: 'user', content }] })).content[0].text;

export const inputs = ['How much is Pro?', 'What does Team cost?'];
export const models = ['claude-haiku-5-5'];

export async function agent(question) {
  const plan = await ask(`Which plan is this about? ${question}`);
  const docs = await searchDocs(plan);
  const news = await searchNews(plan);
  const reviews = await fetchReviews(plan);
  return ask(`Price of ${plan}?\n${docs}\n${news}\n${reviews}`);
}

export const pass = (answer, question) => answer.includes(question.includes('Pro') ? '$20' : '$50');
