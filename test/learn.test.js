import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { casesFrom, learned, readLog, saveRun, split } from '../src/learn.js';
import { tool } from '../src/index.js';
import { prove } from '../src/prove.js';
import { contains, fromTools } from '../src/match.js';

const run = (input, answer, output, more) => JSON.stringify({ input, answer, tools: [{ name: 'docs', input: ['x'], output }], ...more });

test('a log is read line by line, and lines that cannot be used are counted', () => {
  const good = Array.from({ length: 400 }, (_, i) => run(`q${i}`, `It is ${i + 1000}.`, `${i + 1000}`));
  const log = readLog([...good, '{"input": "torn', '[]', 'null', '{"answer": "no question"}', run('a', '', 'x'), JSON.stringify({ input: 'b' }),
    run('c', 'It is 5', '6', { ok: false }), JSON.stringify({ input: 'd', answer: 'x', tools: [{ name: 'docs' }] }), ''].join('\r\n'));
  assert.deepEqual([log.runs.length, log.broken, log.unanswered, log.wrong], [400, 5, 2, 1]);
});

const claude = (q, price, id = 'call_1') => [
  { role: 'user', content: q },
  { role: 'assistant', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'Let me look.' }, { type: 'tool_use', id, name: 'search', input: { q } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: `It costs $${price}.` }] }] },
  { role: 'assistant', content: [{ type: 'text', text: `That is $${price}.` }] },
];
const openai = (q, price) => [
  { role: 'system', content: 'You are a shop.' },
  { role: 'user', content: [{ type: 'text', text: q }] },
  { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'search', arguments: JSON.stringify({ q }) } }, { id: 'b', type: 'function', function: { name: 'now', arguments: '' } }] },
  { role: 'tool', tool_call_id: 'b', content: 'noon' },
  { role: 'tool', tool_call_id: 'a', content: `It costs $${price}.` },
  { role: 'assistant', content: `That is $${price}.` },
];

test('chat messages of Claude and OpenAI are read as runs', () => {
  const read = (...lines) => readLog(lines.map((l) => JSON.stringify(l)).join('\n'));
  const search = { name: 'search', input: [{ q: 'hat?' }], output: 'It costs $20.' };
  assert.deepEqual(read(claude('hat?', 20), { messages: claude('hat?', 20), model: 'x' }).runs, Array(2).fill({ input: 'hat?', answer: 'That is $20.', tools: [search] }));
  assert.deepEqual(read({ messages: openai('hat?', 20) }).runs, [{ input: 'hat?', answer: 'That is $20.', tools: [search, { name: 'now', input: [{}], output: 'noon' }] }]);

  const counts = ({ runs, ...left }) => ({ runs: runs.length, ...left });
  const none = { runs: 0, broken: 0, unanswered: 0, wrong: 0, longer: 0, failed: 0 };
  // One line per model call: only the last one has the answer.
  assert.deepEqual(counts(read(claude('a', 1).slice(0, 1), claude('a', 1).slice(0, 2), claude('a', 1).slice(0, 3), claude('a', 1))), { ...none, runs: 1, unanswered: 3 });
  assert.deepEqual(counts(read([...claude('a', 1), ...claude('b', 2)])), { ...none, longer: 1 }, 'an agent that is asked one question cannot repeat a conversation');
  assert.deepEqual(counts(read({ messages: claude('a', 1), ok: false })), { ...none, wrong: 1 });
  const lost = claude('a', 1).filter((m, i) => i !== 2);
  const image = [{ role: 'user', content: [{ type: 'image', source: {} }, { type: 'text', text: 'what is it?' }] }, { role: 'assistant', content: 'A hat.' }];
  assert.deepEqual(counts(read([], [null], { messages: [] }, { messages: 'x' }, lost, image)), { ...none, broken: 6 });
});

test('a chat that could give a wrong test is left out', () => {
  const read = (line) => {
    const { runs, ...left } = readLog(JSON.stringify(line));
    return runs[0] ?? Object.keys(left).find((why) => left[why]);
  };
  const use = (id, q) => ({ type: 'tool_use', id, name: 'search', input: { q } });
  const result = (id, content, more) => ({ type: 'tool_result', tool_use_id: id, content, ...more });
  const chat = (...turns) => turns.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content }));
  const outputs = (run) => run.tools.map((t) => t.output);

  // Some servers start counting again in every round.
  assert.deepEqual(outputs(read(chat('two?', [use('0', 'hat')], [result('0', '$20')], [use('0', 'scarf')], [result('0', '$35')], 'Hat $20, scarf $35'))), ['$20', '$35']);
  assert.deepEqual(outputs(read(chat('a?', [use('1', 'hat')], [result('1')], 'Nothing'))), ['']);
  assert.equal(read(chat('two?', [use('0', 'a'), use('0', 'b')], [result('0', '1'), result('0', '2')], '1 and 2')), 'broken');
  assert.equal(read(chat('two?', [use(undefined, 'a')], [result(undefined, '1')], '1')), 'broken');
  assert.equal(read(chat('hat?', [use('1', 'hat')], [result('1', '$20'), { type: 'text', text: 'And the scarf?' }], 'It is $35.')), 'longer');
  assert.equal(read(chat('hat?', [use('1', 'hat')], [result('1', [{ type: 'image', source: {} }, { type: 'text', text: '$20' }])], '$20')), 'broken');
  assert.equal(read(chat('hat?', [use('1', 'hat')], [result('1', 'timeout after 30 seconds', { is_error: true })], 'It timed out after 30 seconds.')), 'failed');
  assert.equal(read(chat('hat?', [{ type: 'text', text: 'Looking.' }, use('1', 'hat')])), 'unanswered');
  assert.equal(read([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'Looking.', tool_calls: [{ id: 'a', function: { name: 'x' } }] }]), 'unanswered');
  assert.equal(read([{ role: 'user', content: 'a' }, { role: 'assistant', content: null, function_call: { name: 'x', arguments: '{}' } }, { role: 'function', name: 'x', content: '5' }, { role: 'assistant', content: '5' }]), 'broken');
  assert.equal(read(chat('hat?', [use('1', 'hat')], [result('1', '$20'), result('2', '$35')], '$20')), 'broken', 'a result without its call');
  assert.equal(read({ messages: chat('hat?', 'Blue.'), conversation: 'c1', status: 'resolved' }).answer, 'Blue.', 'a name someone gave their own chat');
  // Lines in our own format stay as they were, whatever else they hold.
  assert.equal(read({ input: 'q', answer: 'It is 5.', longer: true, messages: [] }).input, 'q');
});

test('OpenAI Responses logs are read as runs', () => {
  const read = (line) => {
    const { runs, ...left } = readLog(JSON.stringify(line));
    return runs[0] ?? Object.keys(left).find((why) => left[why]);
  };
  const call = (id, q) => ({ type: 'function_call', call_id: id, name: 'search', arguments: JSON.stringify({ q }) });
  const result = (id, output) => ({ type: 'function_call_output', call_id: id, output });
  const said = (text, type = 'output_text') => ({ type: 'message', role: 'assistant', content: [{ type, text, annotations: [] }] });
  const asked = { role: 'user', content: [{ type: 'input_text', text: 'hat?' }] };
  const rounds = [{ type: 'reasoning', summary: [] }, said('Looking.'), call('a', 'hat'), call('b', 'cap'), result('b', '$35'), result('a', [{ type: 'input_text', text: '$20' }]), ...['web_search', 'file_search', 'code_interpreter', 'image_generation', 'mcp'].map((t) => ({ type: `${t}_call`, id: t })), { type: 'mcp_list_tools' }];
  const run = { input: 'hat?', answer: 'It is $20.', tools: [{ name: 'search', input: [{ q: 'hat' }], output: '$20' }, { name: 'search', input: [{ q: 'cap' }], output: '$35' }] };
  for (const line of [
    [{ role: 'developer', content: 'You are a shop.' }, asked, ...rounds, said('It is $20.')],
    { messages: [asked, ...rounds, said('It is $20.')] },
    // The last call as it was sent and returned.
    { input: [asked, ...rounds], output: [{ type: 'reasoning', summary: [] }, said('It is $20.')] },
  ]) assert.deepEqual(read(line), run);
  assert.deepEqual(read({ input: 'hat?', output: [said('A hat.')] }), { input: 'hat?', answer: 'A hat.', tools: [] });

  assert.equal(read({ input: 'hat?', output: [call('a', 'hat')] }), 'unanswered');
  assert.equal(read({ input: [asked, ...rounds], output: [said('No', 'refusal')] }), 'unanswered');
  assert.equal(read({ input: [asked, said('$20'), { role: 'user', content: 'cap?' }], output: [said('$35')] }), 'longer');
  assert.equal(read({ input: [asked, call('a', 'hat')], output: [said('It is $20.')] }), 'broken', 'a call without a result');
  assert.equal(read({ input: [result('a', '$20')], output: [said('It is $20.')] }), 'broken', 'the question is in an earlier response');
  assert.equal(read({ input: 'And the cap?', previous_response_id: 'r', output: [said('$35')] }), 'broken');
  assert.equal(read({ input: 'And the cap?', conversation: { id: 'c' }, output: [said('$35')] }), 'broken');
  assert.equal(read([asked, result('gone', '$20'), said('It is $20.')]), 'broken', 'a result without its call');
  assert.equal(read([asked, { ...said('It is'), status: 'incomplete' }]), 'unanswered');
  // What it said on the way is not the answer.
  const looked = [asked, call('a', 'hat'), result('a', '$20')];
  const search = { type: 'web_search_call', id: 'w' };
  assert.equal(read([...looked, said('Let me search.'), search]), 'unanswered');
  assert.equal(read({ input: looked, output: [said('Let me search.'), search, { type: 'reasoning' }] }), 'unanswered');
  assert.equal(read({ input: [...looked, said('Let me think.')], output: [{ type: 'reasoning' }] }), 'unanswered');
  assert.equal(read({ input: looked, output: [said('It is')], status: 'incomplete' }), 'unanswered');
  assert.equal(read({ input: looked, output: [said('It is $20.')], status: 'completed' }).answer, 'It is $20.');
  assert.equal(read([asked, { type: 'computer_call', call_id: 'c' }, said('It is $20.')]), 'broken');
  assert.equal(read({ input: 'q', output: [said('no')], answer: 'yes' }).answer, 'yes', 'our own format comes first');
});

test('a chat log is enough to prove a cut, and no tool runs for real', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  const search = tool('search', () => assert.fail('ran for real'));
  const agent = async (q) => `That is ${(await search({ q })).match(/\$\d+/)?.[0]}.`;
  const filler = 'Nothing of use is on this line.\n'.repeat(60);
  try {
    const log = Array.from({ length: 90 }, (_, i) => claude(`hat p${i}?`, 1000 + i)).map((m, i) => JSON.stringify(m).replace('It costs', JSON.stringify(`${filler}The hat p${i} costs`).slice(1, -1)));
    const cases = [];
    for (const c of casesFrom(readLog(log.join('\n')).runs)) cases.push({ run: await saveRun(dir, 'a', c), set: 'prove', must: c.must });
    const report = await prove(agent, { cases, dir, pass: (a) => /\$1\d\d\d/.test(a) });
    assert.deepEqual([report.verdict, report.realTools ?? []], ['SAFE', []]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('an answer must contain the numbers, names and dates it took from a tool', () => {
  const must = (answer, output, input = '?') => fromTools(answer, [output], input).found.map((f) => f.value);
  assert.deepEqual(must('The Pro plan is $20 a month.', 'Pro: $20 a month', 'How much is Pro?'), ['20']);
  assert.deepEqual(must('Ask Priya Shah before 5 May 2026.', { owner: 'Priya Shah', until: '2026-05-05' }), ['5 May 2026', 'Priya Shah']);
  assert.deepEqual(must('I do not know 77.', 'nothing'), []);
  for (const [text, value, yes] of [
    ['It costs $1,200.00', '1200', true], ['It costs $12000', '1200', false], ['On May 5, 2026', '5 May 2026', true], ['On May 6, 2026', '5 May 2026', false],
    ['ask priya shah', 'Priya Shah', true], ['Priyanka', 'Priya', false], ['You can not get a Refund.', 'refund', true], ['It is $20.', '$20', true],
  ]) assert.equal(contains(text, value), yes, `${value} in "${text}"`);
});

test('questions are split the same way every time, and none is in both parts', () => {
  const cases = casesFrom(readLog(Array.from({ length: 396 }, (_, i) => run(`q${i % 390}`, `It is ${i + 1000}.`, `${i + 1000}`)).join('\n')).runs);
  assert.equal(cases.length, 390);
  assert.deepEqual(cases.find((c) => c.input === 'q0').must, ['1390'], 'the last answer counts');
  const parts = split(cases);
  const names = (set) => parts.filter((c) => c.set === set).map((c) => c.input);
  assert.deepEqual([names('choose').length, names('prove').length, new Set([...names('choose'), ...names('prove')]).size], [98, 292, 390]);
  assert.deepEqual(split([...cases].reverse()), parts);
  assert.notDeepEqual(names('choose').slice(0, 5), ['q0', 'q1', 'q2', 'q3', 'q4']);
  const sizes = (n) => split(cases.slice(0, n)).filter((c) => c.set === 'prove').length;
  assert.deepEqual([sizes(100), sizes(40), sizes(4)], [83, 30, 3], 'enough to prove with comes first');
});

/** A project with the example shop agent and a log of its runs. */
async function project(work, change = (lines) => lines) {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  try {
    mkdirSync(join(dir, 'node_modules'));
    symlinkSync(resolve('.'), join(dir, 'node_modules/getshorn'), 'dir');
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(dir, '.gitignore'), 'node_modules/');
    copyFileSync('examples/shop.js', join(dir, 'shop.js'));
    const log = execFileSync(process.execPath, ['shop.js'], { cwd: dir, encoding: 'utf8' }).trim().split('\n');
    writeFileSync(join(dir, 'logs.jsonl'), change(log).join('\n'));
    // From here on the real tool is broken: only the saved results can answer.
    writeFileSync(join(dir, 'shop.js'), readFileSync(join(dir, 'shop.js'), 'utf8').replace('const product = products.find', "throw new Error('the real tool ran');\n  const product = products.find"));
    const { SHORN_DIR, ...env } = process.env;
    const shorn = (args, input = '') => spawnSync(process.execPath, [resolve('src/cli.js'), ...args], { cwd: dir, input, encoding: 'utf8', env });
    await work({ dir, shorn, read: (name) => readFileSync(join(dir, name), 'utf8') });
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test('from a log to a verdict, with no tool running for real', () => project(async ({ dir, shorn, read }) => {
  const stopped = shorn(['learn', 'logs.jsonl', 'shop.js'], 'y\ny\n');
  assert.match(stopped.stderr, /nothing was written/);
  assert.ok(!existsSync(join(dir, 'check.js')) && !existsSync(join(dir, 'check.cases.json')) && !existsSync(join(dir, '.shorn')));

  const made = shorn(['learn', 'logs.jsonl', 'shop.js'], `n\nwhat\ny\ne\n$${'1'} | Armchair\ns\n${'y\n'.repeat(6)}`);
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /121 runs read, 1 skipped \(1 not a run\)\n120 different questions/);
  assert.match(made.stdout, /1 of these 10 answers were wrong/);
  assert.match(made.stdout, /30 questions to choose cuts, 89 to prove them/);
  assert.match(made.stdout, /Your log has: search_products/);
  assert.equal(read('.gitignore'), 'node_modules/\n.shorn/\ncheck.cases.json\nlogs.jsonl\n');
  const cases = JSON.parse(read('check.cases.json'));
  const first = made.stdout.match(/\(1 of 10\)\n  Q: (.*)/)[1];
  const third = made.stdout.match(/\(3 of 10\)\n  Q: (.*)/)[1];
  assert.ok(!cases.some((c) => c.input === first), 'a wrong answer is left out');
  assert.deepEqual(cases.find((c) => c.input === third).must, ['$1', 'Armchair']);
  assert.match(shorn(['learn', 'logs.jsonl', 'shop.js']).stderr, /already exists/);

  const no = shorn(['slim', 'check.js', '--prove'], 'n\n');
  assert.match(no.stdout, /run for real if called with something that is not in the log: search_products/);
  assert.match(no.stdout, /free check +search_products at 30 lines loses the answer in 0 of 30 runs[^]*up to 89 pairs. It stops at \$1\.00[^]*NOT PROVEN +nothing was run/);

  writeFileSync(join(dir, 'check.cases.json'), read('check.cases.json').replace('["$1","Armchair"]', '["costs"]'));
  const yes = shorn(['slim', 'check.js', '--prove', '--yes']);
  assert.match(yes.stdout, /SAFE +\d+% fewer tokens\n +95% sure the pass rate drops by less than 10 points[^]*83 pairs: original 83 passed, cut 83 passed\n[^]*Saves \$[\d.]+ per 1,000 runs/, yes.stdout + yes.stderr);
  assert.doesNotMatch(yes.stdout, /ran for real/);
  assert.deepEqual(JSON.parse(read('check.slim.json')), { tools: { search_products: { keep: 30 } } });

  // Plain slim leaves the questions alone that are kept for proving.
  const quick = JSON.parse(shorn(['slim', 'check.js', '--times', '1', '--json']).stdout);
  assert.equal(quick.inputs, 30);
}, (log) => [...log, '{"input": "torn']));

test('with 40 questions it says so at once, and offers a bigger limit', () => project(({ shorn }) => {
  assert.match(shorn(['learn', 'logs.jsonl', 'shop.js'], 'y\n'.repeat(10)).stdout, /too few to prove/);
  const { stdout } = shorn(['slim', 'check.js', '--prove']);
  assert.match(stdout, /NOT PROVEN +a limit of 10 points needs 83 questions to prove a cut with, and there are 30\n +nothing was run/);
  assert.doesNotMatch(stdout, /testing/);
}, (log) => log.slice(0, 40)));

test('questions without a value can be filled in later, and saved runs are kept out of git wherever they are', () => project(({ shorn, read, dir }) => {
  const made = shorn(['learn', 'logs.jsonl', 'shop.js', '--dir', 'mine'], 'y\n'.repeat(10));
  assert.match(made.stdout, /2 have no number, name or date/);
  assert.match(read('.gitignore'), /^mine\/$/m);
  assert.doesNotMatch(read('.gitignore'), /\.shorn/);
  const cases = JSON.parse(read('check.cases.json'));
  const empty = cases.filter((c) => !c.must.length);
  assert.deepEqual([cases.length, empty.length], [120, 2]);
  writeFileSync(join(dir, 'check.cases.json'), JSON.stringify(cases.map((c) => (c.must.length ? c : { ...c, must: ['sorry'] }))));
  writeFileSync(join(dir, 'check.slim.json'), '{"tools":{}}');
  const { stdout } = shorn(['slim', 'check.js', '--prove', '--dir', 'mine'], 'n\n');
  assert.match(stdout, /up to 90 pairs/);
  assert.match(stdout, /check\.slim\.json is from an earlier time/);
}, (log) => log.map((l, i) => (i < 2 ? JSON.stringify({ ...JSON.parse(l), answer: 'Sorry, no idea.' }) : l))));

test('tool names in a log cannot put code into the check file', () => project(({ shorn, read }) => {
  assert.equal(shorn(['learn', 'logs.jsonl', 'shop.js'], 'y\n'.repeat(10)).status, 0);
  const code = read('check.js').split(/[\n\r\u2028\u2029]/).filter((l) => l.includes('process.exit'));
  assert.ok(code.length === 1 && code[0].startsWith('//'), code.join('\n'));
}, (log) => log.slice(0, 20).map((l) => JSON.stringify({ ...JSON.parse(l), tools: [...JSON.parse(l).tools, { name: 'a\u2028process.exit(9)\n//', output: '' }] }))));

test('a cases file that was edited wrongly is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  const file = join(dir, 'c.json');
  const load = (cases) => (writeFileSync(file, JSON.stringify(cases)), learned(file));
  try {
    assert.deepEqual(load([{ input: 'a', must: [], set: 'prove' }, { input: 'b', must: ['1'], set: 'prove' }]).cases.map((c) => c.input), ['b'], 'not filled in, so not used');
    assert.throws(() => load([{ input: 'a', set: 'prove' }]), /must look like/);
    assert.throws(() => load([{ input: 'a', must: ['1'], set: 'both' }]), /must look like/);
    assert.throws(() => load([{ input: 'a', must: ['1'], set: 'prove' }, { input: 'a', must: ['1'], set: 'choose' }]), /twice/);
    const { pass } = load([{ input: 'a', must: ['1', 'Ann'], set: 'prove' }]);
    assert.deepEqual([pass('Ann has 1', 'a'), pass('Ann has 2', 'a'), pass(null, 'a')], [true, false, false]);
    assert.throws(() => pass('x', 'b'), /not in the cases file/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
