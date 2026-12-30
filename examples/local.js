// The support agent on a small model running on your own machine with Ollama: free, no account.
// Another model: OLLAMA_MODEL=name node src/cli.js record examples/local.js
import { wrap } from '../src/index.js';
import { inputs, pass, supportAgent } from './support-parts.js';

const model = process.env.OLLAMA_MODEL ?? 'qwen3:4b';

// Ollama speaks the OpenAI chat format, so a small client with the same shape is enough for wrap().
const client = wrap({
  chat: {
    completions: {
      async create(body) {
        const res = await fetch('http://127.0.0.1:11434/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
        return res.json();
      },
    },
  },
});

const shape = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };

async function ask(prompt) {
  const reply = await client.chat.completions.create({
    model,
    max_tokens: 200,
    // Qwen3 thinks out loud unless it is told not to and also given a fixed answer shape.
    reasoning_effort: 'none',
    response_format: { type: 'json_schema', json_schema: { name: 'reply', schema: shape } },
    messages: [{ role: 'user', content: prompt }],
  });
  if (reply.choices[0].finish_reason !== 'stop') throw new Error(`model stopped early: ${reply.choices[0].finish_reason}`);
  return JSON.parse(reply.choices[0].message.content).answer;
}

export const name = 'local-support';
export { inputs, pass };
export const agent = supportAgent(ask);
