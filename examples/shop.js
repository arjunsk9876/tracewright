// A shop's support agent, with a fake model and a fake search, so it needs no API key and costs nothing.
// Run it to get a log with 120 questions, as if customers had asked them:
//   node examples/shop.js > logs.jsonl
import { pathToFileURL } from 'node:url';
import { tool, wrap } from 'getshorn';

const COLOURS = ['Amber', 'Birch', 'Cobalt', 'Copper', 'Ivory', 'Linen', 'Maple', 'Olive', 'Pearl', 'Slate', 'Teal', 'Walnut'];
const THINGS = ['Armchair', 'Bookcase', 'Desk', 'Lamp', 'Mirror', 'Rug', 'Shelf', 'Sofa', 'Stool', 'Table'];
const products = COLOURS.flatMap((colour, c) => THINGS.map((thing, t) => ({ name: `${colour} ${thing}`, price: 101 + c * 50 + t * 3 })));

const searchProducts = tool('search_products', async (question) => {
  const product = products.find((p) => question.includes(p.name));
  const other = Array.from({ length: 70 }, (_, i) => `Delivery and returns, part ${'abcdefg'[i % 7]}: nothing about a price here.\n`);
  return [...other.slice(0, 40), `The ${product.name} costs $${product.price}.\n`, ...other.slice(40)].join('');
});

// Stands in for `new Anthropic()`: it finds the price in what the tool returned.
const client = wrap({
  messages: {
    async create({ messages }) {
      const prompt = messages[0].content;
      const text = prompt.match(/The [\w ]+ costs \$\d+/)?.[0] ?? 'I do not know';
      return { content: [{ type: 'text', text: `${text}.` }], usage: { input_tokens: Math.ceil(prompt.length / 4), output_tokens: 12 } };
    },
  },
});

export async function agent(question) {
  const found = await searchProducts(question);
  const reply = await client.messages.create({ model: 'claude-sonnet-5-6', max_tokens: 200, messages: [{ role: 'user', content: `${question}\n\n${found}` }] });
  return reply.content[0].text;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const { name } of products) {
    const input = `How much is the ${name}?`;
    console.log(JSON.stringify({ input, answer: await agent(input), tools: [{ name: 'search_products', input: [input], output: await searchProducts(input) }] }));
  }
}
