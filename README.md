# tracewright

Local-first debugger for LLM agent runs. Zero dependencies, no account, nothing leaves your machine.

- **Timeline**: waterfall of every LLM call, tool call and step, with tokens and cost.
- **Run diff**: align two runs step by step and see where they first diverged.
- **Replay**: re-run an agent but serve the steps before step N from a recorded run, so you only pay for (and wait on) what you are debugging.

```bash
node examples/demo.js          # records three fake agent runs
node src/cli.js ui --open      # viewer at http://localhost:7777
node src/cli.js ls
node src/cli.js diff <runA> <runB>
```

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

Usage objects with `input_tokens/output_tokens` or `prompt_tokens/completion_tokens` are recognized.
Outside a `trace()` every wrapper is a plain passthrough, so instrumented code is safe to ship.

## Replay

```js
await trace('my-agent', agent, { replay: 'r-abc123', from: 3 });
```

Spans that finished before step 3 return their recorded output without running. Step 3 onward runs live.
The viewer shows a copy-paste snippet for any step you click.

Caveat: steps are numbered in start order, so replay assumes the agent calls spans in the same order up to `from`.
Spans that ran concurrently, or code that branches on randomness before `from`, can misalign; mismatched spans simply run live.

## Storage

One JSONL file per run in `./.tracewright/runs/` (override with `TRACEWRIGHT_DIR` or `--dir`). Plain text, greppable, easy to commit as a fixture.

Inputs and outputs are stored as-is, so traces can contain prompts and secrets. `.tracewright/` is git-ignored by default in this repo; keep it that way.

The viewer binds to 127.0.0.1 only and rejects non-loopback `Host` headers.

## Test

```bash
npm test
```

## Roadmap

OpenAI/Anthropic client auto-instrumentation, Python SDK, live streaming of in-flight spans, search across runs, trace export/import.

MIT
