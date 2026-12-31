// An agent where the model decides which tool to use next, until it can answer. Local model, free.
import { askFor } from './ollama.js';
import { fetchReviews, inputs, pass, searchDocs, searchNews } from './support-parts.js';

const tools = { search_docs: searchDocs, search_news: searchNews, fetch_reviews: fetchReviews };
const reply = {
  action: { type: 'string', enum: [...Object.keys(tools), 'answer'] },
  text: { type: 'string' },
};
const system = `You answer support questions about Acme. Each turn, choose one action:
search_docs: search the help center: plans, prices, features, security. text = what to search for.
search_news: search the company blog: company news, no product facts. text = what to search for.
fetch_reviews: read customer opinions: no prices or product facts. text = the topic.
answer: reply to the customer in one sentence, using only what the tools returned. text = the reply.`;

// Small models tend to repeat themselves. Saying this next to each result works better than in the instructions.
const next = (used) => `You have already used ${used}. Answer the question if you can, otherwise choose a different action.`;

export const name = 'picks-tools';
export { inputs, pass };

export async function agent(question) {
  const messages = [{ role: 'system', content: system }, { role: 'user', content: question }];
  for (let turn = 0; turn < 6; turn++) {
    const { action, text } = await askFor(reply, messages);
    if (action === 'answer') return text;
    const result = await tools[action](text);
    messages.push({ role: 'assistant', content: JSON.stringify({ action, text }) }, { role: 'user', content: `Result:\n${result}\n\n${next(action)}` });
  }
  return 'I could not find that.';
}
