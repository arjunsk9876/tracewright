// The support agent on a small model running on your own machine with Ollama: free, no account.
import { askFor } from './ollama.js';
import { inputs, pass, supportAgent } from './support-parts.js';

const ask = async (prompt) => (await askFor({ answer: { type: 'string' } }, [{ role: 'user', content: prompt }])).answer;

export const name = 'local-support';
export { inputs, pass };
export const agent = supportAgent(ask);
