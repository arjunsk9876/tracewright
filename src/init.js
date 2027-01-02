import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const TODO = 'TODO:';
/** Inputs nobody has filled in yet. Running them would only waste model calls. */
export const unfinished = (inputs) => Array.isArray(inputs) && inputs.some((i) => typeof i === 'string' && i.startsWith(TODO));

const withoutComments = (code) => code.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, '');

/** The keys of an object literal, given the code after its opening brace. */
function keysOf(code) {
  let rest = code.replace(/(['"])(?:\\.|(?!\1)[^\\\n])*\1|`(?:\\[\s\S]|[^`\\])*`/g, "''");
  // Fold what is nested, from the inside out, until only the object's own commas and brace are left.
  for (let before; before !== rest;) {
    before = rest;
    rest = rest.replace(/\([^(){}[\]]*\)|\[[^(){}[\]]*\]|\{[^(){}[\]]*\}/g, ' ');
  }
  return rest.split('}')[0].split(',').map((part) => part.trim().match(/^(?:async\s+)?([\w$]+)/)?.[1]).filter(Boolean);
}

/** Names a file exports, found by reading it: importing it could start a server or call a model. */
export function exportsOf(source) {
  const code = withoutComments(source);
  const names = new Set();
  for (const [, name] of code.matchAll(/^\s*export\s+(?:async\s+)?(?:function\s*\*?\s*|const\s+|let\s+)([\w$]+)/gm)) names.add(name);
  for (const [, list] of code.matchAll(/^\s*export\s*\{([^{}]*)\}/gm)) {
    for (const part of list.split(',')) {
      const name = part.trim().match(/(?:^|\sas\s+)([\w$]+)$/)?.[1];
      if (name) names.add(name);
    }
  }
  const object = code.match(/^\s*module\.exports\s*=\s*\{/m);
  if (object) keysOf(code.slice(object.index + object[0].length)).forEach((name) => names.add(name));
  for (const [, name] of code.matchAll(/^\s*(?:module\.)?exports\.([\w$]+)\s*=/gm)) names.add(name);
  if (/^\s*export\s+default\b/m.test(code) || /^\s*module\.exports\s*=(?!\s*\{)/m.test(code)) names.add('default');
  return [...names];
}

const LIKELY = ['agent', 'runAgent', 'run', 'ask', 'answer', 'chat', 'main', 'default'];
const pick = (names) => LIKELY.find((n) => names.includes(n)) ?? names[0];

const EXPECTED = `// Each question, and some text that a good answer must contain. Use a few different ones.
const expected = {
  '${TODO} a question for your agent': '${TODO} text from the right answer',
};

export const inputs = Object.keys(expected);
export const pass = (answer, question) => answer.includes(expected[question]);
`;
const FREEZE = `
// Tools that send, pay, save or delete something. They never run during tests.
export const freeze = [];
`;

const OWN = {
  '@anthropic-ai/sdk': `import Anthropic from '@anthropic-ai/sdk';
import { tool, wrap } from 'getshorn';

const client = wrap(new Anthropic());
const lookUp = tool('look_up', async (question) => '${TODO} what your tool finds');

export async function agent(question) {
  const found = await lookUp(question);
  const reply = await client.messages.create({
    model: 'claude-opus-5-6',
    max_tokens: 4000,
    messages: [{ role: 'user', content: \`\${question}\\n\\n\${found}\` }],
  });
  return reply.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}
`,
  openai: `import OpenAI from 'openai';
import { tool, wrap } from 'getshorn';

const client = wrap(new OpenAI());
const lookUp = tool('look_up', async (question) => '${TODO} what your tool finds');

export async function agent(question) {
  const found = await lookUp(question);
  const reply = await client.chat.completions.create({
    model: '${TODO} a model',
    messages: [{ role: 'user', content: \`\${question}\\n\\n\${found}\` }],
  });
  return reply.choices[0].message.content;
}
`,
  ...Object.fromEntries([['@ai-sdk/openai', 'createOpenAI', 'openai'], ['@ai-sdk/anthropic', 'createAnthropic', 'anthropic']].map(([name, create, provider]) => [name, `import { ${create} } from '${name}';
import { generateText } from 'ai';
import { recordFetch, tool } from 'getshorn';

const ${provider} = ${create}({ fetch: recordFetch() });
const lookUp = tool('look_up', async (question) => '${TODO} what your tool finds');

export async function agent(question) {
  const found = await lookUp(question);
  const { text } = await generateText({ model: ${provider}('${TODO} a model'), prompt: \`\${question}\\n\\n\${found}\` });
  return text;
}
`])),
};

function readPackage(from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const file = join(dir, 'package.json');
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
    if (dirname(dir) === dir) return {};
  }
}

const AI_SDK = /(?:\bfrom\s*|\brequire\(\s*)['"](?:ai|@ai-sdk\/[\w-]+)['"]/;

/** Places in the agent's file where model calls are not recorded yet: [{ line, code }]. */
function unwrapped(source, aiSdk) {
  const at = (found) => source.split('\n').flatMap((code, i) => (found(code) && !/^\s*(?:\/\/|\*)/.test(code) ? [{ line: i + 1, code: code.trim() }] : []));
  const clients = at((code) => /\bnew (?:Anthropic|OpenAI)\w*\s*\(/.test(code) && !/wrap\(|recordFetch\(/.test(code));
  if (!aiSdk || /\brecordFetch\(/.test(source)) return clients;
  const made = at((code) => /(?<!function )\bcreate[A-Z]\w*\(/.test(code));
  // Without a provider of its own, the file uses a ready-made one, and that one has no fetch of ours.
  return [...clients, ...(made.length ? made : at((code) => /['"]@ai-sdk\/[\w-]+['"]/.test(code)))];
}

/** What a check file exports when its questions come from a log. */
const LEARNED = (cases, tools) => `// The questions from your log, and what each answer must contain: read and change them in ${cases}.
// To judge answers in another way, take pass out of the next line and export your own pass(answer, question).
export const { cases, inputs, pass } = learned(new URL('./${cases}', import.meta.url));
${FREEZE.replace('during tests.', `during tests.\n// Your log has: ${tools.join(', ') || 'no tools'}`)}`;

/**
 * Writes a check file in `cwd`, for the agent in `agentFile` or with a small agent to fill in. Never overwrites.
 * Returns { file, agent?, others?, unwrapped?, commonjs?, aiSdk?, recorded? }. `aiSdk` means the file uses the Vercel AI SDK.
 */
export function init(options) {
  const { write, ...made } = prepare(options);
  write();
  return made;
}

/**
 * The same without writing it yet: call write() for that. With `cases`, the name of a cases file, the questions come
 * from there, and `tools` are the names of the tools in the log.
 */
export function prepare({ cwd = process.cwd(), agentFile, cases, tools } = {}) {
  const pkg = readPackage(cwd);
  const file = pkg.type === 'module' ? 'check.js' : 'check.mjs';
  for (const name of ['check.js', 'check.mjs']) {
    if (existsSync(join(cwd, name))) throw new Error(`${name} already exists, so nothing was written`);
  }
  const write = (text) => () => writeFileSync(join(cwd, file), text, { flag: 'wx' });

  if (!agentFile) {
    const installed = { ...pkg.dependencies, ...pkg.devDependencies };
    const sdk = Object.keys(OWN).find((name) => installed[name]);
    if (!sdk) throw new Error('which file has your agent?  shorn init <agent.js>\n(with @anthropic-ai/sdk, openai, @ai-sdk/openai or @ai-sdk/anthropic in package.json, plain "init" writes a small agent to start from)');
    return { file, write: write(`${OWN[sdk]}\n${EXPECTED}${FREEZE}`) };
  }

  const path = resolve(cwd, agentFile);
  if (!existsSync(path)) throw new Error(`no such file: ${agentFile}`);
  const source = readFileSync(path, 'utf8');
  const names = exportsOf(source);
  const agent = pick(names);
  if (!agent) throw new Error(`${agentFile} exports nothing. Export the function that takes a question and returns the answer, then run this again`);
  const near = relative(cwd, path).replaceAll('\\', '/');
  const from = JSON.stringify(near.startsWith('.') ? near : `./${near}`);
  const what = agent === 'default' ? 'run' : agent === 'agent' ? '{ agent as run }' : agent === 'run' ? '{ run }' : `{ ${agent} as run }`;
  const code = `import ${what} from ${from};${cases ? "\nimport { learned } from 'getshorn';" : ''}

// Takes one question, returns the answer as text. Change this if yours is called differently.
export const agent = (question) => run(question);

${cases ? LEARNED(cases, tools) : `${EXPECTED}${FREEZE}`}`;
  const aiSdk = AI_SDK.test(withoutComments(source));
  return { file, write: write(code), agent, others: names.filter((n) => n !== agent), unwrapped: unwrapped(source, aiSdk), aiSdk, commonjs: !/^\s*(?:import|export)\b/m.test(source), recorded: /['"]getshorn['"]/.test(withoutComments(source)) };
}
