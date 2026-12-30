// A small support agent on a real Claude model. This one costs money: see the README.
import Anthropic from '@anthropic-ai/sdk';
import { wrap } from '../../src/index.js';
import { inputs, pass, supportAgent } from '../support-parts.js';

const client = wrap(new Anthropic());

async function ask(prompt) {
  const reply = await client.messages.create({
    model: 'claude-opus-5-6',
    max_tokens: 4000,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: prompt }],
  });
  if (reply.stop_reason !== 'end_turn') throw new Error(`model stopped early: ${reply.stop_reason}`);
  return reply.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

export const name = 'support';
export const models = ['claude-haiku-5-5', 'claude-sonnet-5-6'];
export { inputs, pass };
export const agent = supportAgent(ask);
