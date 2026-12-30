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

`messages.create`, `beta.messages.create`, `chat.completions.create` and `responses.create` are recorded,
streaming included (`stream: true`). The `.stream()` helpers are not traced. Inside a trace the call returns
a plain promise, so `.withResponse()` is only available outside one.

## Blame: which step broke it?

Give it a good run, a bad run and a check. It swaps one step at a time from the good run into the bad
one, reruns, and tells you the first swap that fixes the answer.

```js
import { blame } from 'tracewright';

const { culprit } = await blame(agent, { good: 'r-aaa', bad: 'r-bbb', pass: (answer) => answer.includes('$20') });
```

```bash
node examples/blame.js   # runs without API keys
```

Steps after the swapped one run live if their input changed, so only use it where rerunning your tools
is safe (no emails, payments or deletes). Set `tries` above 1 for flaky models. It tests one step at a
time, so two steps that are only wrong together are not found.

## Prune: which steps do you not need?

Give it a passing run and a check. It empties one step's result at a time and reruns. If the answer
still passes, that step was not needed, and you see the cost, tokens and time it took.

```js
import { prune } from 'tracewright';

const { removable, saved } = await prune(agent, { run: 'r-aaa', pass: (answer) => answer.includes('$20') });
```

```bash
node examples/prune.js   # runs without API keys
```

"Not needed" means your check still passes on this one input. Try several inputs before deleting a step,
and make the check strict. It reruns your agent, so the same side-effect warning as `blame` applies.

## Your plans and costs

Claude models are priced automatically from Anthropic's list prices. For others, add a price once:

```bash
node src/cli.js plan price my-model 3 15     # USD per 1M input / output tokens
```

With `wrap(client)`, how each call is billed is read from the client's credential (API key or Claude
plan token; only the prefix is checked, the key is never stored). Set it by hand only for calls made
without `wrap`, or to add a budget:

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
