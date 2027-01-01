import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { exportsOf } from '../src/init.js';

/** A new project with these files, where tracewright is installed. */
function project(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  const run = (...args) => spawnSync(process.execPath, [resolve('src/cli.js'), ...args], { cwd: dir, encoding: 'utf8' });
  try {
    mkdirSync(join(dir, 'node_modules'));
    symlinkSync(resolve('.'), join(dir, 'node_modules/tracewright'), 'dir');
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), typeof text === 'string' ? text : JSON.stringify(text));
    fn(run, dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}
const fill = (dir, file) => writeFileSync(join(dir, file), readFileSync(join(dir, file), 'utf8')
  .replace(/'TODO: a question.*?'/, "'How much is Pro?'").replace(/'TODO: text.*?'/, "'$24'"));

test('exportsOf reads names without running the file', () => {
  assert.deepEqual(exportsOf(`
    // export function old() {}
    /* export const older = 1; */
    export async function ask(q) {}
    export const x = 1;
    export { a, b as c };
    export default ask;
  `).sort(), ['a', 'ask', 'c', 'default', 'x']);
  assert.deepEqual(exportsOf('module.exports = { run, other: thing };\nexports.more = 1;'), ['run', 'other', 'more']);
  assert.deepEqual(exportsOf('module.exports = {\n  run: async (q) => `a ${f({ b: q })}, c`,\n  async ask(q, { x }) { return [1, 2]; },\n  key,\n  ...rest,\n};'), ['run', 'ask', 'key']);
  assert.deepEqual(exportsOf('module.exports = async (q) => q;'), ['default']);
  assert.deepEqual(exportsOf('const secret = 1;'), []);
});

test('init writes a check file that works once its TODOs are filled in', () => {
  for (const [type, file, source, name] of [
    ['module', 'check.js', 'export const helper = 1;\nexport async function ask(q) { return look(q); }', 'ask\\(\\)'],
    ['module', 'check.js', 'export default async (q) => look(q);', 'the default export'],
    [undefined, 'check.mjs', 'module.exports = { run: async (q) => look(q) };', 'run\\(\\)'],
  ]) {
    const get = type ? "import { tool } from 'tracewright';" : "const tool = (n, f) => async (q) => (await import('tracewright')).tool(n, f)(q);";
    project({ 'package.json': { type }, 'bot.js': `${get}\nconst look = tool('look', async () => 'Pro is $24.');\n${source}` }, (run, dir) => {
      const first = run('init', 'bot.js');
      assert.match(first.stdout, new RegExp(`^wrote ${file}, using ${name} from bot\\.js`), first.stderr);
      const early = run('audit', file);
      assert.match(early.stderr, /still has TODO/);
      assert.ok(!readdirSync(dir).includes('.tracewright'), 'nothing was run');
      fill(dir, file);
      assert.match(run('audit', file).stdout, /reliable    3 of 3 runs passed/);
      assert.match(run('init', 'bot.js').stderr, /already exists, so nothing was written/);
    });
  }
});

test('init points at clients that are not recorded yet', () => {
  project({ 'package.json': { type: 'module' }, 'bot.js': "const client = new Anthropic();\nexport const agent = async (q) => q;" }, (run) => {
    assert.match(run('init', 'bot.js').stdout, /bot\.js:1  const client = new Anthropic\(\);/);
  });
});

test('init knows the Vercel AI SDK, where the client is a provider', () => {
  const agent = 'export const agent = async (q) => q;';
  const shown = (source) => {
    let out;
    project({ 'package.json': { type: 'module' }, 'bot.js': `${source}\n${agent}` }, (run) => (out = run('init', 'bot.js').stdout));
    return out;
  };
  const made = shown("import { createOpenAI } from '@ai-sdk/openai';\nconst openai = createOpenAI({});");
  assert.match(made, /bot\.js:2  const openai = createOpenAI\(\{\}\);\n/);
  assert.match(made, /import \{ recordFetch, tool as record \} from 'tracewright'/);
  assert.doesNotMatch(made, /wrap\(/);
  assert.match(shown("import { openai } from '@ai-sdk/openai';"), /bot\.js:1  import \{ openai \}/);
  assert.doesNotMatch(shown("import { createOpenAI } from '@ai-sdk/openai';\nimport { recordFetch } from 'tracewright';\nconst openai = createOpenAI({ fetch: recordFetch() });"), /let tracewright see/);
});

test('record says so when it saw no model call', () => {
  project({ 'package.json': { type: 'module' }, 'check.js': "export const inputs = ['q'];\nexport const agent = async () => 'x';\nexport const pass = () => true;" }, (run) => {
    assert.match(run('record', 'check.js').stdout, /pass  q\n  no model call was recorded/);
  });
});

test('init without a file needs an SDK, and starts from that one', () => {
  project({ 'package.json': { type: 'module' } }, (run, dir) => {
    assert.match(run('init').stderr, /which file has your agent/);
    assert.match(run('init', 'nope.js').stderr, /no such file/);
    assert.ok(!readdirSync(dir).some((f) => f.startsWith('check')));
  });
  for (const [sdk, call] of [['@anthropic-ai/sdk', 'new Anthropic()'], ['openai', 'new OpenAI()'], ['@ai-sdk/openai'], ['@ai-sdk/anthropic']]) {
    project({ 'package.json': { type: 'module', dependencies: { [sdk]: '*' } } }, (run, dir) => {
      assert.match(run('init').stdout, /^wrote check\.js\n/);
      assert.ok(readFileSync(join(dir, 'check.js'), 'utf8').includes(call ? `wrap(${call})` : '({ fetch: recordFetch() })'));
      assert.equal(spawnSync(process.execPath, ['--check', join(dir, 'check.js')]).status, 0);
    });
  }
});
