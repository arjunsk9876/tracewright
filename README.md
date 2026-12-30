# tracewright

Local-first debugger for LLM agent runs. Zero dependencies, no account, nothing leaves your machine.

- **Timeline**: waterfall of every LLM call, tool call and step, with tokens and cost.
- **Run diff**: align two runs step by step and see where they first diverged.
- **Replay**: re-run an agent but serve the steps before step N from a recorded run, so you only pay for (and wait on) what you are debugging.

```bash
node examples/demo.js          # records three fake agent runs
node src/cli.js ui --open      # viewer at http://localhost:7777
node src/cli.js ls
node src/cli.js show            # latest run in the terminal (--step 2 for details)
node src/cli.js diff <runA> <runB>
node src/cli.js search "timeout"
```

## Anthropic and OpenAI clients

```js
import { trace, wrap } from 'tracewright';

const client = wrap(new Anthropic()); // or wrap(new OpenAI())

await trace('my-agent', async () => {
  await client.messages.create({ model, max_tokens, messages });
});
```

Recorded: `messages.create`, `messages.parse` and `messages.stream` (also under `beta`), and OpenAI's
`chat.completions.create` and `responses.create`, streaming included. The SDK's tool runner and OpenAI's
`.stream()` helpers work but are not recorded. Inside a trace, `create` returns a plain promise, so
`.withResponse()` is only available outside one.

Checked against `@anthropic-ai/sdk` 1.25.0 with a local stand-in for the API. The OpenAI SDK is not yet tested.

## Prune: what can your agent do without?

Prune finds waste by rerunning your agent, not by guessing from logs. It answers three questions:

- **not needed**: which steps can go?
- **too big**: which results hold far more than the answer uses?
- **cheaper ok**: which model calls still pass on a cheaper model?

Write a check file: your agent, and what a good answer looks like.

```js
// check.js
export const inputs = ['How much is Pro?', 'What does Team cost?'];
export const agent = async (input) => { /* your traced agent */ };
export const pass = (answer, input) => answer.includes('$20');
export const models = ['claude-haiku-5-5'];  // optional: cheaper models to try
export const freeze = ['send_email'];        // optional: never execute these while testing
```

```bash
node src/cli.js record examples/agent.js   # run it once per input
node src/cli.js prune examples/agent.js    # this example uses fakes: no API keys, no real spend
```

```
  needed       llm messages.create
  needed       tool search_docs
  not needed   tool search_news
  not needed   tool fetch_reviews
  needed       llm messages.create #2
  trimming     tool search_docs: finding how much of its result is used
  too big      tool search_docs: 1% of its result was enough
  cheaper ok   llm messages.create: claude-haiku-5-5 instead of claude-sonnet-5-6
  needs more   llm messages.create #2: claude-haiku-5-5 is not enough
  final check  6 fresh runs with all cuts

saves per run, of $0.0025:
  drop 2 unneeded               217ms, 465 tok, $0.0009 (38%)
  trim 1 big result, up to      708 tok, $0.0014 (57%)
  cheaper model for 1           <$0.0001 (1%)

final check: with all cuts, 6 of 6 fresh runs passed
```

**How it works.** A step's result is emptied (or shrunk by halves, or the call is moved to another model)
and the agent is rerun. A change is kept only if the answer still passes on every input, and it stays in
place while the next one is tested, so the whole report holds *together*. Savings are measured from the
reruns, including the smaller prompts that later calls get.

**What it spends.** Unchanged steps come from the recording and identical calls are made once, but calls
with new input are real. Prune stops after $1 of priced model calls (`--max-cost`) or 200 reruns, and may
go over by one rerun. Calls to models without a known price are counted but not capped: set one with
`plan price`.

**Before you trust it**

- **Reruns execute your tools.** Put anything that sends, pays, writes or deletes in `freeze`, and wrap
  it with `tool()`: code that is not traced cannot be frozen.
- **It is only as good as `pass` and `inputs`.** "Not needed" means your check still passed on these inputs.
- **Trim savings are a ceiling.** They show how much of a result went unused, not which part to cut next time.
- **Models vary.** While searching, one pass is enough and recorded replies are reused. At the end, all cuts
  together are run 3 times per input with every model call made again (`--confirm n`), and the pass count is
  reported. If any fail, the original agent is run as often for comparison. Use `--tries 3` for a stricter search.
- Cheaper models are only tried on calls made through `wrap(client)`.
- `untested` means the agent took a path that skipped a changed step, so passing proves nothing about it.

Options: `--models a,b`, `--tries n`, `--confirm n`, `--max-cost usd`, `--run id`, `--no-trim`, `--json`. In code:
`prune(agent, { runs, pass, freeze, models, tries, confirm, maxCost })`. The agent is called with the `meta.input`
you recorded: `trace(name, () => agent(input), { meta: { input } })`.

### On a real model

Free, on your own machine: [examples/local.js](examples/local.js) is a small support agent on a local model.
It needs [Ollama](https://ollama.com) running and a model of about 2.5 GB.

```bash
ollama pull qwen3:4b
node src/cli.js record examples/local.js
node src/cli.js prune examples/local.js
```

[examples/real/support.js](examples/real/support.js) is the same agent on Claude. It makes paid API
calls; `--max-cost` limits what prune spends.

```bash
cd examples/real && npm install
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
node ../../src/cli.js record support.js
node ../../src/cli.js prune support.js --max-cost 0.50
```

## Flaky: it works, except when it doesn't

Runs each recorded input several times, asking the model again each time while tools answer from the
recording. If some runs pass and some fail, it hands a pair to `blame` and names the step that differs.

```bash
node src/cli.js record check.js
node src/cli.js flaky check.js --times 5
```

```
4 of 5 passed  How much is it for one person?
  culprit: step 0 messages.create (same input, different result)
    bad:  Team
    good: Pro
```

*Same input, different result* means that step itself varies: tighten its prompt. Without that note, the step
was given something different, so also look at what came before it. An input that always fails is reported
as 0 passed, with nothing to compare. The check file, `freeze` and `--max-cost` work as in `prune`.

**Did my fix work?** Change the prompt or the code and run `flaky` again. It compares with the last time:

```
6 of 6 passed  How much is it for one person?
  last time 1 of 6: better
```

With few runs, a small difference is often luck. It says `better` or `worse` only when a gap that size would
come up by chance less than 5% of the time; otherwise it says so, and a higher `--times` can settle it.
Tools still answer from the recording unless their input changed, so after changing a tool itself, `record` again.

In code: `flaky(agent, { runs, pass, times, freeze, maxCost })`.

## Blame: which step broke it?

Give it a good run and a bad run. It swaps one step at a time from the good run into the bad one, reruns,
and reports the first swap that fixes the answer.

```bash
node src/cli.js blame check.js <goodRun> <badRun>
node examples/blame.js                      # demo without API keys
```

The warnings above apply here too. It tests one step at a time, so two steps that are only wrong together
are not found.

Reruns made by `prune`, `flaky` and `blame` are hidden from `ls`; use `ls --all` to see them.

## Your plans and costs

Claude models are priced automatically from Anthropic's list prices. For others, add a price once:

```bash
node src/cli.js plan price my-model 3 15     # USD per 1M input / output tokens
```

With `wrap(client)`, how each call is billed is read from the client's credential: an API key means pay per
token (only its prefix is checked, the key is never stored). Sign-in tokens can belong to a pay-per-use
account or a plan, so those count as pay per token unless you say otherwise. You can also set a budget:

```bash
node src/cli.js plan set anthropic api --budget 20          # shows when you are over
node src/cli.js plan set openai subscription --monthly 20   # shown as covered by the plan
node src/cli.js plan                                        # this month's use
```

Settings live in `~/.tracewright/config.json`. Nothing is read from your provider accounts.
A chat subscription does not pay for API-key calls: use `subscription` only for agents that run on the plan itself.
Costs are estimates: cache writes use the 5-minute rate, and batch, fast mode and regional pricing are not applied.

## Instrument your agent

```js
import { configure, trace, llm, tool, span } from 'tracewright';

configure({ prices: { 'my-model': { input: 3, output: 15 } } }); // USD per 1M tokens, optional

const ask = llm('chat', callModel, { model: 'my-model' }); // result.usage is picked up automatically
const search = tool('web_search', webSearch);

await trace('my-agent', async () => {
  const plan = await ask('plan the task');
  await span('step', 'custom thing', async (s) => {
    s.set('note', 'anything you want to inspect later');
    return doWork();
  });
});
```

Usage objects with `input_tokens/output_tokens` or `prompt_tokens/completion_tokens` are recognized,
including prompt-cache counts. Price cache tokens with `cacheRead` / `cacheWrite`; without them they are
billed at the `input` price.

### Streaming

If a wrapped call returns an async iterable (an SDK stream, an async generator), iterate it as usual:
tracewright records the chunks, text and usage as they pass. A stream you stop reading early is marked
partial. OpenAI only reports usage on streams if you ask (`stream_options: { include_usage: true }`).
Outside a `trace()` every wrapper is a plain passthrough, so instrumented code is safe to ship.

## Replay

```js
await trace('my-agent', agent, { replay: 'r-abc123', from: 3 });
```

Spans that finished before step 3 return their recorded output without running. Step 3 onward runs live.
The viewer shows a copy-paste snippet for any step you click.

A step before `from` still runs live, and is tagged in the viewer, if:

- its input changed since the recording (pass `match: 'position'` to ignore inputs, for example when
  they contain timestamps or random ids);
- the recording is incomplete: it failed, was truncated (over `maxField`), or was a partly read stream.

A replayed stream can be iterated (and `finalMessage()` / `finalChatCompletion()` called if the original
had them), but other SDK stream methods such as `.on()` are not recreated. Recorded values are plain JSON,
so class instances and dates come back as plain objects and strings.

Caveat: steps are numbered in start order, so replay assumes the agent calls spans in the same order up to `from`.
Spans that ran concurrently, or code that branches on randomness before `from`, can misalign; mismatched spans run live.

### What if this step had returned something else?

```js
await trace('my-agent', agent, { replay: 'r-abc123', override: { 2: { hits: [] } } });
```

Step 2 returns your value without running. Later steps are served from the recording only while their
input is unchanged, so just the ones affected by your edit run live. Parent steps, and raw `span()`
calls with no recorded input, always run live here.

## Storage

One JSONL file per run in `./.tracewright/runs/` (override with `TRACEWRIGHT_DIR` or `--dir`). Plain text, greppable, easy to commit as a fixture.

Inputs and outputs are stored as-is, so traces can contain prompts and secrets. `.tracewright/` is git-ignored by default in this repo; keep it that way.

The viewer binds to 127.0.0.1 only and rejects non-loopback `Host` headers.

## Test

```bash
npm test
```

## Roadmap

Python SDK, trace export/import.

MIT
