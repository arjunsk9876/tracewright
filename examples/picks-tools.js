// An agent where the model decides which tool to use next, until it can answer. Local model, free.
import { askFor } from './ollama.js';
import { fetchReviews, inputs, pass, searchDocs, searchNews } from './support-parts.js';

const tools = { search_docs: searchDocs, search_news: searchNews, fetch_reviews: fetchReviews };
const reply = {
  action: { type: 'string', enum: [...Object.keys(tools), 'answer'] },
  text: { type: 'string' },
};
const system = `You answer support questions about Acme. Each turn, choose one action:
search_docs: search the help center. text = what to search for.
search_news: search the company blog. text = what to search for.
fetch_reviews: read customer reviews. text = the topic.
answer: reply to the customer in one sentence, using only what the tools returned. text = the reply.`;

export const name = 'picks-tools';
export { inputs, pass };

export async function agent(question) {
  const messages = [{ role: 'system', content: system }, { role: 'user', content: question }];
  for (let turn = 0; turn < 6; turn++) {
    const { action, text } = await askFor(reply, messages);
    if (action === 'answer') return text;
    const result = await tools[action](text);
    messages.push({ role: 'assistant', content: JSON.stringify({ action, text }) }, { role: 'user', content: `Result:\n${result}` });
  }
  return 'I could not find that.';
}
