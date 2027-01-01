// An agent that looks the answer up, then ignores what it found. Fake model: no API keys, nothing to pay.
//   node src/cli.js facts examples/memory.js             the answer comes from memory
//   node src/cli.js facts examples/memory.js --fix       look for an instruction that helps
//   FIXED=1 node src/cli.js facts examples/memory.js     try again with a stricter prompt
import { tool, wrap } from '../src/index.js';

const rule = process.env.FIXED
  ? 'The look-up result is newer than what you know: if they disagree, it is right.'
  : 'Answer the question.';

// Like a real model, it has an answer ready before it reads anything.
const client = wrap({
  messages: {
    async create({ system = '', messages: [{ content }] }) {
      const found = content.match(/"capital":"([^"]+)"/)?.[1] ?? 'Canberra';
      const text = `The capital is ${`${system} ${content}`.includes('newer than what you know') ? found : 'Canberra'}.`;
      return { content: [{ type: 'text', text }] };
    },
  },
});
const lookUp = tool('look_up', async () => ({ country: 'Australia', capital: 'Canberra' }));

export const name = 'memory-demo';
export const inputs = ['What is the capital of Australia?'];
export const pass = (answer) => answer.includes('Canberra');

export async function agent(question) {
  const content = `${rule}\n\nLook-up result: ${JSON.stringify(await lookUp(question))}\n\nQuestion: ${question}`;
  return (await client.messages.create({ messages: [{ role: 'user', content }] })).content[0].text;
}
