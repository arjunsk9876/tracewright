// An agent that only sometimes gets it right. Fake model: no API keys, nothing to pay.
//   node src/cli.js record examples/flaky.js
//   node src/cli.js flaky examples/flaky.js --times 6             find the step that varies
//   FIXED=1 node src/cli.js flaky examples/flaky.js --times 6     try again with a better prompt
import { tool, wrap } from '../src/index.js';

const pickPlan = process.env.FIXED
  ? 'Which plan fits? One person means Pro, a group means Team.'
  : 'Which plan fits?';

let picks = 0;
const client = wrap({
  messages: {
    async create({ messages: [{ content }] }) {
      let text = content;
      if (content.startsWith('Which plan')) text = content.includes('means') || picks++ % 6 === 0 ? 'Pro' : 'Team';
      return { content: [{ type: 'text', text }] };
    },
  },
});
const ask = async (content) => (await client.messages.create({ messages: [{ role: 'user', content }] })).content[0].text;
const getPrice = tool('get_price', async (plan) => ({ Pro: '$24', Team: '$58' })[plan]);

export const name = 'flaky-demo';
export const inputs = ['How much is it for one person?'];
export const pass = (answer) => answer.includes('$24');

export async function agent(question) {
  const plan = await ask(`${pickPlan}\n\n${question}`);
  return ask(`${plan} costs ${await getPrice(plan)} a month.`);
}
