# Reference

The details behind the [README](../README.md).

## Init

`shorn init <agent.js>` writes `check.js` (`check.mjs` in a CommonJS project) in the current folder, and never
overwrites one. If your file exports several things it prefers names like `agent`, `run` and `ask`, and tells you the others.
Without a file, and with `@anthropic-ai/sdk`, `openai`, `@ai-sdk/openai` or `@ai-sdk/anthropic` in your `package.json`, it
writes a small agent to start from. If your file uses the Vercel AI SDK, its advice is for that library.
Other commands refuse the file while a question still says TODO, so nothing is spent on placeholders.

## Audit

Runs `flaky`, `facts` and `slim --off` on your recorded inputs, then lists what to do, each with the command for it.
It saves nothing next to your code. If the agent never passes, it stops after the first part.

Options: `--times n` (runs per input, default 3), `--max-cost usd` (for all three together), `--run id`, `--json`.
The limit of 200 reruns counts for each part. With 3 runs, a rare failure is easily missed: use `flaky --times 20` for that.

## Prune

**How it works.** A step's result is emptied (or shrunk by halves, or the call is moved to another model)
and the agent is rerun. A change is kept only if the answer still passes on every input, and it stays in
place while the next one is tested, so the whole report holds *together*. Savings are measured from the
reruns, including the smaller prompts that later calls get.

**What it spends.** Unchanged steps come from the recording and identical calls are made once, but calls
with new input are real. Prune stops after $1 of priced model calls (`--max-cost`) or 200 reruns, and may
go over by one rerun. If nothing was recorded yet, recording each input counts towards the limit too. Calls to models without a known price are counted but not capped: set one with
`plan price`.

**Before you trust it**

- **Reruns execute your tools.** Put anything that sends, pays, writes or deletes in `freeze`, and wrap
  it with `tool()`: code that is not traced cannot be frozen. See [Tools that run for real](#tools-that-run-for-real).
- **It is only as good as `pass` and `inputs`.** "Not needed" means your check still passed on these inputs.
- **Trim savings are a ceiling.** Prune shows the part of each result that was enough, for each input. Other inputs
  will need other parts, so use it to make a tool return less (only matching lines, fewer fields), not as a fixed cut.
- **Models vary.** While searching, one pass is enough and recorded replies are reused. At the end, all cuts
  together are run 3 times per input with every model call made again (`--confirm n`), and the pass count is
  reported. If any fail, the original agent is run as often for comparison. Use `--tries 3` for a stricter search.
- Cheaper models are only tried on calls made through `wrap(client)` or `recordFetch()`.
- `untested` means the agent took a path that skipped a changed step, so passing proves nothing about it.

**When the model picks the tools.** The path can change from run to run, so:

- A cut that makes the agent take extra steps counts as `needed`, even if the answer is still right.
- `repeated` means the agent made the same tool call earlier in the run and got the same result.
- The final check places each cut by occurrence ("the 1st call to search_docs"), not by step number. If the agent
  skipped a cut step in some runs, it tells you how many runs reached every cut.
- A tool called with an input seen in the recording answers from it. A new input runs the tool for real, unless
  it is in `freeze`.

Options: `--models a,b`, `--tries n`, `--confirm n`, `--max-cost usd`, `--run id`, `--no-trim`, `--json`. In code:
`prune(agent, { runs, pass, freeze, models, tries, confirm, maxCost })`. The agent is called with the `meta.input`
you recorded: `trace(name, () => agent(input), { meta: { input } })`.

## Tools that run for real

While your agent is tested, its tools answer from the recording. When one can't, it runs for real, and the command
says so at the end:

```
these tools ran for real, not from the recording:
  search  6 times in 6 runs: called with something new
    recorded  [{"query":"pro plan","at":1767225600000}]
    now       [{"query":"pro plan","at":1767225612345}]
    see one:  shorn show r-...
If one of them sends, saves or changes something, list it in freeze.
```

"Something new" can be a new question from the model, which is normal. A time or a random id in the input, as
here, is not: it makes every rerun run the tool again, so leave it out of what you pass to `tool()`.

A tool that is not wrapped with `tool()` always runs for real. You see "used without tool()" when the model asked for
a tool and got an answer, but no step was recorded in between. That needs model calls made through `wrap(client)` or `recordFetch()`.
`record` says it right away. You also see it when your agent refused the call itself, and then it is fine.

If a tool in `freeze` is not wrapped at all, the command stops with an error: before the first rerun when your
recording shows it, or else after the first run that used it.

`check` runs every tool for real on purpose, so it has no such list. With `--json` and in code, look for `realTools`
and `unwrapped` in the report. They are left out when empty.

## Slim

`prune` tells you what to change. `slim` makes some of those changes for you: it shortens tool results before the model sees them, and can switch tools off.

**What is kept.** Text is split into lines and sentences, lists into items. The ones sharing the most words with the
tool's arguments stay, in their original order, and rare words count for more. JSON stays valid and objects keep their
fields. Results under 200 characters are never cut, nor are results where no word matches. A short page or list has nothing to cut.
Shortened text ends with a line like `[120 of 150 lines were left out. Other search words may find them.]`, so an agent that
picks its own tools can search again. Lists that lose items get no such line, and JSON stays valid. A long text inside JSON does get one.

**How it is tested.** The original agent runs `--times` times per input (default 5). Then each tool, biggest results
first, is tried with 30 and 100 lines or items, and the first size that passes on every input is kept. One miss is
forgiven if the next two runs pass, because models slip now and then. At the end all of it runs `--times` times per
input. If it passes less often than the original, every tool is cut one step less and checked again. The rules are saved to `<check file>.slim.json` only if the agent passed at
least as often as the original, on fewer tokens. Models are asked again each time; tools answer from the recording.

**Before you trust it**

- **Lines that matter for other questions can get cut.** Matching is by word, so a search for "cost" does not find
  "price". Over 90 searches written by Qwen3 4B on a
  12,900 character page, 30 lines held the needed line 89 times and 10 lines only 77, so 30 is the least it tries.
  Put questions of every kind you expect in `inputs`.
- **Shorter is not always cheaper.** An agent that picks its own tools may search again when it gets less. If that
  costs more than it saves, nothing is saved to the file.
- **It is a quick test, not proof.** With 10 runs each, a cut that drops an agent from 95% to 80% still passes about one time in
  four. To be sure, [prove it](#proving-a-cut).
- Only tools wrapped with `tool()` are shortened, and code that reads the result itself gets the short one too.
- Recordings keep the full result. What the model got is in the input of its call.

**Switching tools off.** With `--off`, each tool is first tried switched off: it does not run, and returns an empty
value of the same shape. What passes is saved as `{ "off": true, "returns": "" }`. An answer can also pass without a
tool that saves or sends something, and then switching it off breaks your app without an error. Tools in `freeze` are never
switched off, so list those there, and read the names it prints before you use the file. Model calls you do not need
are not removed: `prune` lists them.

Options: `--off`, `--times n`, `--max-cost usd`, `--run id`, `--json`. In code: `slim(agent, { runs, pass, times, freeze, off, maxCost })`
returns `{ ok, rules, before, after }`. `useSlim(rules)` takes a path, a file URL or the rules; `useSlim(null)` turns it off.
To set a size by hand, edit the file: `{ "tools": { "search": { "keep": 30 } } }`.

## Learning from logs

`shorn learn <log.jsonl> <agent.js>` writes `check.js` and `check.cases.json` from saved runs. One run per line:

```json
{"input": "How much is Pro?", "answer": "The Pro plan is $20 a month.", "tools": [{"name": "search_docs", "input": ["Pro"], "output": "Pro: $20 a month"}], "ok": true}
```

- `input` is what your agent is called with. A tool's `name` must be the one you give `tool()`, and its `input` the list of arguments.
  If they differ, the saved result is not found and the tool runs for real.
- `tools` and `ok` can be left out. Runs with `"ok": false` are skipped, and so are broken lines and runs without an answer. It tells you how many.
- When a question is in the log more than once, the last answer with a value from a tool counts.

**Chat logs.** A line can also be the messages of one run, in the format of Claude's Messages API or OpenAI's Chat Completions or Responses, as
`[...]` or `{"messages": [...], "ok": true}`. For Responses, `{"input": ..., "output": [...]}` of the last call works too, if its `input` holds the whole run:

- The user's message becomes the `input`, as text. If your agent is called with something else, change `agent` in `check.js`.
- A tool's input is the arguments the model wrote, as one object: `search({ q: "Pro" })`. If your code calls the tool in another way, the saved
  result is not found and the tool runs for real. Its output is the text the model got.
- The last message must be the answer. If your log has a line for every model call, only the complete ones are used.
- Chats where the user wrote more than once are skipped, and so are those with images or with a tool result marked `is_error`.
- Left out as "not a run": Responses with a `previous_response_id` or `conversation`, tool results without their call, OpenAI's computer, shell, custom
  and tool search tools, MCP approvals, and its old `function_call`.

**What a good answer is.** An answer passes when it contains every number, name and date that the saved answer took from a tool, however
it is written: $1,200.00 is 1200, and May 5 is 5 May. Questions without such a value are not used, but are in
`check.cases.json` with an empty `must`, for you to fill in. You confirm ten examples. "No" leaves that
question out, "edit" lets you type what the answer must contain, and "skip" leaves it as it is. Nothing is written before the last one.
To change more, edit `check.cases.json`, or take `pass` out of the line with `learned` in `check.js` and export your own `pass(answer, question)`.

**Two sets.** Up to a quarter of the questions is for choosing cuts, and the rest is for proving them, so a cut is never tested on
questions it was chosen with. The split is random, but always the same for the same questions. The other commands use only the first set.

The tool results are saved in `.shorn/` like recorded runs. That folder, the cases file and the log hold what your users asked, so they are
added to `.gitignore`.

## Proving a cut

`shorn slim <check.js> --prove` says whether shorter tool results are safe.

1. **The free check.** Each size is tried on the saved results of the first set. A size that loses a needed value even once is dropped.
   No model is asked. This needs a check file from `shorn learn`.
2. **Pairs.** The original and the cut agent answer the same question, a new one for each pair. After each pair it looks at the score so far.

| | |
|---|---|
| `SAFE` | 95% sure that the pass rate drops by less than 10 points. The cuts are saved to `<check file>.slim.json` |
| `WORSE` | the cut agent gives fewer good answers. It cuts less, and tries once more on new questions if enough are left |
| `NOT PROVEN` | the questions or the money ran out, a model call failed, or the original agent fails too often to compare with |

**Tools.** They answer from the saved runs. One that is called with something else runs for real, and it tells you which before it asks. Tools in
`freeze` never run, and must be wrapped with `tool()`: otherwise it stops before the first run.

**What SAFE does not promise**

- It is for one proof. The same questions are used each time, so trying again until it says SAFE proves nothing. After a change, learn from a new log.
- Frozen tools give their saved result whatever they are asked. If only the cut agent asks for something that is not in the saved run, that
  counts as a wrong answer. If both do, as when the model writes an email, nobody looks at what it wrote.
- It is about questions like the ones in your log. It says nothing about new kinds of questions.
- A bad answer that still contains the right number passes. So does a wrong saved answer that you did not notice.
- A drop of less than the limit is possible. Use `--limit 5` for a stricter one. That needs more questions and about twice the pairs.
- About 1 in 20 cuts that really are as bad as the limit can still be called SAFE. For worse ones it is far less.

**How many questions.** 10 points takes at least 83 pairs, so about 110 questions in the log. 5 points takes at least 157 pairs, and 20 points 47. That is
when hardly any run fails: with an agent that is right 95% of the time, 5 points takes about 290. It stops
after about 2.4 times that many: 200 pairs for 10 points.

**What it costs.** It shows where it will stop, and asks. That is what the recorded runs cost times the number of runs, or $1 for
runs from a log, which hold no cost. `--max-cost` sets it. Only a run that costs more than every run before it can go over. If the first pairs show that the money is not enough, it stops and says how much is.
Models without a known price are not counted: [set one](#your-plans-and-costs) first.

Four runs go at the same time. Use `--parallel 1` if your agent keeps something in memory between questions. The verdict does not depend on it, unless the money runs out.

Options: `--limit points`, `--parallel n`, `--yes`, `--off`, `--max-cost usd`, `--json` (with `--yes`).

## Facts

Tests whether an answer comes from your tools. The agent first runs until it passes (up to 3 times). Each number, name and date
in that answer that is also in a tool result is then changed in all tool results, and the agent runs `--times` times (default 3).

| Result | Meaning |
| --- | --- |
| `used` | The answer changed with the tool. |
| `IGNORED` | In at least one run the old value was still there. It came from the model's memory or from your prompt. |
| `unclear` | The answer had neither value, or both numbers, or the run failed, or the agent did not call the tool that time. |
| `WEAK TEST` | `pass` accepted an answer with the changed value. `prune` and `slim` rely on `pass`, so fix this first. |
| `no source` | The number or date is in no tool result: the agent worked it out, or made it up. |

- Names are found by their capital letter and swapped for made-up ones, also in places like `priya@acme.com`. Not tested:
  names that only ever start a sentence, words in all capitals (`API`), and words that are also written small.
- A model that argues ("It is Canberra, not Marlow") counts as `IGNORED`: no tool said the old name any more.
- Dates can be written differently in the tool result and the answer (`2024-01-05` and "5 January 2024" are the same day).
  The day and month change, the year stays. `1/5/2024` can be either way round, so it is read the way that fits the tool result.
- Times, versions, ranges like "5-7 March", and anything that is already in the question are left alone.
- If the agent passes a changed value on to another tool, that call is not in the recording, so the tool runs for real.
  List tools that send or save something in `freeze`.
- The change is made on the way to the agent. Your tools answer from the recording, and the trace shows the real result.
- A sum or a converted price has `no source`, even when it is right.

**`--fix`** runs when something was ignored. It adds an instruction to every model call made through `wrap(client)` or `recordFetch()`, first at the
end of the prompt, then in the system prompt, and stops when every answer follows. Calls made another way cannot be changed.
It is only suggested if all normal runs with it still pass. In an agent with several turns, "at the end" means after every
user message and tool result.

Options: `--times n`, `--fix`, `--max-cost usd`, `--run id`, `--json`. In code:
`facts(agent, { runs, pass, times, freeze, maxCost, fix })`, where `fix` is `true` or a list of your own instructions.

## Flaky

Each recorded input is run `--times` times (default 5). The model is asked again every time; tools answer from
the recording.

*Same input, different result* means that step itself varies: tighten its prompt. Without that note, the step
was given something different, so also look at what came before it. An input that always fails is reported
as 0 passed, with nothing to compare. The check file, `freeze` and `--max-cost` work as in `prune`.

With few runs, a small difference is often luck. It says `better` or `worse` only when a gap that size would
come up by chance less than 5% of the time; otherwise it says so, and a higher `--times` can settle it.
Tools still answer from the recording unless their input changed, so after changing a tool itself, `record` again.

**Wasted work.** Each input shows its tokens per run, and how many runs made the same tool call twice and got the same
result. A call with other input, or with a new result, does not count. Telling the model which tool it just used can
stop this: see `examples/picks-tools.js`.

In code: `flaky(agent, { runs, pass, times, freeze, maxCost })`.

## Check

The first run saves how often each input passes to `<check file>.baseline.json`, next to your check file. Commit
it. Later runs compare with it and never change it, except to add new inputs. `--save` accepts the current results
as the new baseline.

| Exit code | Meaning |
| --- | --- |
| 0 | not worse |
| 1 | the agent got worse |
| 2 | could not tell: no baseline in CI, no inputs, a failed model call, the spending limit, or your code ended the program |

**Everything runs for real**, tools included, because any part may have changed. That is different from `flaky`,
where tools answer from the recording. Tools in `freeze` never run: they answer from your latest recording of that
input, or with `null` if there is none. A CI machine has no recordings, so if your agent needs those answers, save
the baseline without them too: `npx shorn check check.js --save --dir "$(mktemp -d)"`.

**Luck.** An input that passes less often than before is run again, twice as many times, and judged on those runs
alone, with the 5% rule from `flaky`. Only a drop too big to be luck fails straight away. The totals over all
inputs are compared as well, so small drops everywhere still count. With 5 runs per input it catches big drops,
not a slip from 100% to 90%: use a higher `--times` for that.

**Tokens.** The baseline also keeps the average tokens per run. An input is marked `MORE` when it uses at least 20%
more and at least three quarters of its runs are above the old average. That does not change the exit code, since
better answers can be worth it. Baselines saved before this have no tokens: run `--save` once to add them. Repeated
tool calls are reported as in `flaky`.

On GitHub, with the key stored as a repository secret:

```yaml
# .github/workflows/check.yml
on: pull_request
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: npx shorn check check.js --max-cost 0.50
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

In code: `check(agent, { inputs, pass, baseline, times, freeze, maxCost })`, where `baseline` is a list of
`{ input, passed, total, tokens }` (`tokens` is optional).

## Blame

Give it a good run and a bad run. It swaps one step at a time from the good run into the bad one, reruns,
and reports the first swap that fixes the answer.

The warnings above apply here too. It tests one step at a time, so two steps that are only wrong together
are not found.

Swapping a step makes the model calls after it run again, and they may pass by luck. So when a swap works, the
bad run is also tried without it. If that can pass too, the step is not blamed.

Reruns made by `prune`, `slim`, `facts`, `flaky`, `check` and `blame` are hidden from `ls`; use `ls --all` to see them.

## Your plans and costs

Claude models are priced automatically from Anthropic's list prices. For others, add a price once:

```bash
npx shorn plan price my-model 3 15     # USD per 1M input / output tokens
```

With `wrap(client)`, how each call is billed is read from the client's credential: an API key means pay per
token (only its prefix is checked, the key is never stored). Sign-in tokens can belong to a pay-per-use
account or a plan, so those count as pay per token unless you say otherwise. You can also set a budget:

```bash
npx shorn plan set anthropic api --budget 20          # shows when you are over
npx shorn plan set openai subscription --monthly 20   # shown as covered by the plan
npx shorn plan                                        # this month's use
```

Settings live in `~/.shorn/config.json`. Nothing is read from your provider accounts.
A chat subscription does not pay for API-key calls: use `subscription` only for agents that run on the plan itself.
Costs are estimates: cache writes use the 5-minute rate, and batch, fast mode and regional pricing are not applied.

## Recorded client calls

Recorded: `messages.create`, `messages.parse` and `messages.stream` (also under `beta`), and OpenAI's
`create`, `parse` and `stream` of `chat.completions` and `responses`, and `chat.completions.runTools`. Each call a helper
makes is its own step. `beta.messages.toolRunner` and `beta.messages.thread` are recorded the same way. Inside a trace both send the
full conversation every turn instead of continuing it on the server, so that each recorded request is complete. That means
`thread.previousMessageId` is `null` there. Create the thread inside your agent: one made before the trace started is not recorded.

A model call that fails and is sent again unchanged is replayed as the try that worked.

Wrap the functions you give `runTools` or `toolRunner` with `tool()` to record them too, and to keep them from running
again in reruns. What the SDK passes them besides their input is left out of the recording. Inside a trace, `create` returns a plain promise, so
`.withResponse()` is only available outside one.

OpenAI sends no token count for a chat stream unless you set `stream_options: { include_usage: true }`.

**Other libraries.** `recordFetch()` returns a `fetch` that records model calls, for any library that accepts one:
`createOpenAI({ fetch: recordFetch() })`. Pass your own as `recordFetch(myFetch)`. It records requests whose path ends in
`/messages`, `/chat/completions` or `/responses`, which many providers and local servers use too, and those to Google's Gemini API and the
Vercel AI Gateway. Every other request goes straight through. Only the request body is stored, never the headers with your key. Calls are not recorded twice if you also use `wrap`.
In the Vercel AI SDK, a model written as text (`model: 'openai/...'`) goes through the Gateway. To record those calls, run this before your agent:

```js
import { createGateway } from 'ai';
globalThis.AI_SDK_DEFAULT_PROVIDER = createGateway({ fetch: recordFetch() });
```

`record` tells you when it saw no model call at all.

Prefer `wrap` for the official Anthropic SDK: `recordFetch` leaves its message threads on, so a recorded request can hold only the
newest messages.

Checked against `@anthropic-ai/sdk` 1.25.0, `openai` 7.83.0, and `ai` 7.1.23 with its Gateway,
`@ai-sdk/openai` 4.0.145 and `@ai-sdk/google` 4.0.150, each with a local stand-in for the API.

## Instrument your agent

```js
import { configure, trace, llm, tool, span } from 'getshorn';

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
shorn records the chunks, text and usage as they pass. A stream you stop reading early is marked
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

One JSONL file per run in `./.shorn/runs/` (override with `SHORN_DIR` or `--dir`). Plain text, greppable, easy to commit as a fixture.

Inputs and outputs are stored as-is, so traces can contain prompts and secrets. `.shorn/` is git-ignored by default in this repo; keep it that way.

The viewer binds to 127.0.0.1 only and rejects non-loopback `Host` headers.
