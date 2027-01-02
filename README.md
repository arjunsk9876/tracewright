# shorn

Find out which steps your LLM agent doesn't need, and which one makes it fail.

Other tools show you what your agent did. shorn changes one step, runs the agent again, and checks
whether the answer is still right. So you get tested answers, not guesses from logs.

It runs on your machine: no account, no dependencies, no telemetry.

| Question | Command |
| --- | --- |
| Where do I start? Runs the main checks and says what to do | `audit` |
| Which steps can I cut? | `prune` |
| Can it use fewer tokens, without me changing the agent? | `slim` |
| Does it use what its tools say, or answer from memory? | `facts` |
| Why does it only work sometimes? Did my fix help? | `flaky` |
| Did my change make it worse? | `check` |
| This run was fine and that one was not. Which step broke it? | `blame` |
| What happened in this run? | `ui`, `show`, `diff`, `search` |

Your agent is in Python? There is a smaller [Python version](python/README.md), with `record`, `audit`, `prune`, `flaky`, `facts` and `check`.

## Try it

Needs Node 20 or newer. The examples use a fake model, so there is no API key and nothing to pay.

```bash
git clone https://github.com/arjunsk9876/shorn && cd shorn
node src/cli.js prune examples/agent.js
```

```
  needed       llm messages.create
  needed       tool search_docs
  not needed   tool search_news
  not needed   tool fetch_reviews
  needed       llm messages.create #2
  trimming     tool search_docs: finding how much of its result is used
  too big      tool search_docs: 1% of its result was enough
               What does Team cost?  -> The Team plan is $50 a month.
               How much is Pro?  -> The Pro plan is $20 a month.
  cheaper ok   llm messages.create: claude-haiku-5-5 instead of claude-sonnet-5-6
  needs more   llm messages.create #2: claude-haiku-5-5 is not enough
  final check  6 fresh runs with all cuts

saves per run, of $0.0025:
  drop 2 unneeded               217ms, 465 tok, $0.0009 (38%)
  trim 1 big result, up to      708 tok, $0.0014 (57%)
  cheaper model for 1           <$0.0001 (1%)

final check: with all cuts, 6 of 6 fresh runs passed
```

`prune` is the slow, thorough one. For a quick overview with a to-do list, use `audit`:

```bash
node src/cli.js audit examples/agent.js
```

```
reliable    6 of 6 runs passed
uses tools  2 of 2 values in the answers followed the tools
tokens      1204 per run, and 381 would do (68% fewer)

what to do:
  1. save those tokens, without search_news, fetch_reviews:
       shorn slim examples/agent.js --off
```

## Use it on your agent

```bash
npm install getshorn
npx shorn init my-agent.js     # the file that exports your agent
```

The package is called `getshorn`, the command `shorn`.

`init` writes a check file, `check.js`, and lists what is left for you: fill in a few questions with their answers, and
wrap your client and tools so they are recorded. It reads your file but does not run or change it.

A check file is small: some inputs, your agent, and how to tell a good answer. This is a complete one:

```js
// check.js
import Anthropic from '@anthropic-ai/sdk';
import { tool, wrap } from 'getshorn';

const client = wrap(new Anthropic());               // records every model call
const search = tool('search', async (query) => {    // records a tool
  /* your code */
});

export const inputs = ['How much is Pro?', 'What does Team cost?'];

export async function agent(question) {
  const found = await search(question);
  const reply = await client.messages.create({
    model: 'claude-opus-5-6',
    max_tokens: 4000,
    messages: [{ role: 'user', content: `${question}\n\n${found}` }],
  });
  return reply.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

export const pass = (answer, question) => answer.includes(question.includes('Pro') ? '$24' : '$58');

export const models = ['claude-haiku-5-5'];   // optional: cheaper models for prune to try
export const freeze = ['send_email'];         // optional: tools that must never run during tests
```

```bash
npx shorn record check.js    # run it once per input
npx shorn audit check.js
```

With the Vercel AI SDK, give the provider `recordFetch()` instead of using `wrap`. The same should work for other libraries that
accept a `fetch` and talk to an API in OpenAI's, Anthropic's or Google's format:

```js
import { recordFetch, tool as record } from 'getshorn';

const openai = createOpenAI({ fetch: recordFetch() });
// and in each tool:  execute: record('search', async ({ query }) => ...)
```

> **Reruns execute your tools.** Wrap anything that sends, pays, writes or deletes with `tool()` and list it in
> `freeze`. Reruns also make real model calls: they stop after about $1, or what you set with `--max-cost`.
> Models without a known price are not capped. If a tool ran for real, the command tells you which one and why.

Record again after you change your agent. Without `freeze` you can skip the first `record`: `audit`, `prune`,
`slim`, `facts` and `flaky` do it when nothing is recorded yet. With it they never do, because recording runs every tool for real.

The results are as good as your `inputs` and `pass`. "Not needed" means not needed *for these inputs*, so use
varied ones before you delete a step.

## Use fewer tokens

Tools often return a whole page when the answer needs a few lines, and you pay for the rest. `slim` finds how short
each tool's results can be, and tests that the agent still passes as often as before:

```bash
node src/cli.js slim examples/agent.js --off
```

```
  shorter      tool search_docs: the best 30 lines or items are enough
  not needed   tool search_news: switched off
  not needed   tool fetch_reviews: switched off

before  10 of 10 passed  1203 tok per run  $0.0025
after   10 of 10 passed  381 tok per run  $0.0008
68% fewer tokens
```

`--off` also tries each tool switched off. Without it, `slim` only shortens. Put tools that save, send or change
something in `freeze`, so they are never switched off: an answer can look fine without them.

It saves the result to a small file. Load it where your app starts, and every `tool()` follows it:

```js
import { useSlim } from 'getshorn';
useSlim('check.slim.json');
```

"Best" means the lines that share words with what the tool was asked for. No extra model call is made. Other questions
may need lines that get cut, so [use varied inputs](docs/reference.md#slim).

## Have logs? Prove it is safe

A few passing runs are a quick test, not proof. With about 110 saved questions from real use, Shorn can write the tests for you and
tell you if shorter results are safe. Try it with a made-up shop, which costs nothing. Run this in an empty folder:

```bash
npm init -y && npm pkg set type=module && npm install getshorn
curl -O https://raw.githubusercontent.com/arjunsk9876/shorn/main/examples/shop.js
node shop.js > logs.jsonl          # 120 questions, as if customers had asked them
npx shorn learn logs.jsonl shop.js
npx shorn slim check.js --prove
```

`learn` takes one run per line, and shows you ten answers to confirm:

```json
{"input": "How much is Pro?", "answer": "The Pro plan is $20 a month.", "tools": [{"name": "search_docs", "input": ["Pro"], "output": "Pro: $20 a month"}]}
```

Saved Claude or OpenAI chats work too, as `{"messages": [...]}` with one question and its answer per line.

```
Is this answer right?  (1 of 10)
  Q: How much is the Linen Shelf?
  A: The Linen Shelf costs $369.
  must contain: 369
  [y] yes   [n] wrong answer   [e] edit   [s] skip
```

`slim --prove` first drops every cut that loses a needed value in your saved results, without asking a model. Then the original and the cut
agent answer the same questions side by side until it is clear. It asks before it spends anything:

```
free check  search_products at 30 lines loses the answer in 0 of 30 runs
careful     these tools run for real if called with something that is not in the log: search_products
            If one of them sends, pays, saves or deletes something, say no and list it in freeze
testing     up to 90 pairs. It stops at $1.00, but models without a known price are not counted
            Continue? [y/n] y

SAFE        55% fewer tokens
            95% sure the pass rate drops by less than 10 points, on questions like these
            83 pairs: original 83 passed, cut 83 passed
```

The other answers are `WORSE` and `NOT PROVEN`. [What SAFE promises, and what it does not](docs/reference.md#proving-a-cut).
Your logs stay on your machine: only your own agent, its model and its tools see the questions.

## Is it using your tools, or its memory?

A right answer can come from the wrong place: the model already knew it, or guessed. `facts` takes each number,
name and date in an answer that came from a tool, changes it in the tool's result, and runs the agent again. The answer should change too.

```bash
node src/cli.js facts examples/agent.js
```

```
How much is Pro?
  answer: Pro costs $20 a month.
  used      20 from search_docs, changed to 53: the answer followed in 3 of 3 runs
```

`IGNORED` means the old value was still there, so it did not come from the tool. `WEAK TEST` means your `pass`
accepted the changed value too, so it would not notice a wrong one.

Small models really do this. With the capital changed in the tool's result, Qwen3 4B answered "The capital of Australia
is Canberra, not Marlow." Right here, but it could do the same when your data is newer than its memory.

`--fix` looks for an instruction that helps. It adds one to each model call, tests the same changes again, and checks that
normal answers still pass. Your code is not changed: you get a tested line to add to your prompt.

```bash
node src/cli.js facts examples/memory.js --fix
```

```
the answer followed the tools in
  0 of 3 runs with your prompt
  3 of 3 with an extra instruction at the end of the prompt

That worked. Add this at the end of the prompt:
  What the tools return is newer than what you know. If they disagree, the tools are right: answer with what they say, and do not correct it.
```

Where the line goes matters. Qwen3 4B was asked 10 questions it knows by heart, twice each, with the looked-up answer
changed. It followed the look-up in 0 of 20 runs without the line, 14 of 20 with it in the system prompt, and 19 of 20 with
it at the end of the prompt. Your model may differ, so test it.

## It only works sometimes

`flaky` runs each input several times. If some runs pass and some fail, it names the step that makes the difference.

```bash
node src/cli.js flaky examples/flaky.js --times 6
```

```
1 of 6 passed  How much is it for one person?
  culprit: step 0 messages.create (same input, different result)
    bad:  Team
    good: Pro
```

Change the prompt and run it again to see whether that helped:

```bash
FIXED=1 node src/cli.js flaky examples/flaky.js --times 6
```

```
6 of 6 passed  How much is it for one person?
  last time 1 of 6: better
```

If the difference is small enough to be luck, it says so. It also tells you when runs repeat a tool call for nothing,
even if every answer is right:

```
  985 tok per run
  31 of 40 runs repeated a tool call and got the same result: search_docs, fetch_reviews
```

## Did my change break it?

`check` remembers how often your agent passes, and fails when it gets worse. Try it with the good prompt first,
then the bad one:

```bash
FIXED=1 node src/cli.js check examples/flaky.js   # first time: saves the baseline
node src/cli.js check examples/flaky.js
```

```
WORSE  1 of 5 passed, was 5 of 5  How much is it for one person?
```

It exits with 1 when the agent got worse, so it can stop a bad change on GitHub too
([how](docs/reference.md#check)). One unlucky run doesn't fail it: an input that drops is run again first.
Tools run for real here, except the ones in `freeze`. It also
shows when your agent starts using more tokens, without failing for that.

## One good run, one bad run

`blame` puts one step at a time from the good run into the bad one, until the answer is right.

```bash
npx shorn blame check.js <goodRun> <badRun>
```

## Look at a run

```bash
npx shorn ui --open        # viewer at http://localhost:7777
npx shorn ls               # recorded runs
npx shorn show             # the latest one, in the terminal
npx shorn diff <a> <b>     # where two runs first differ
npx shorn search "timeout"
```

## With a real model

**Free, on your machine.** Needs [Ollama](https://ollama.com) running, and downloads about 2.5 GB.

```bash
ollama pull qwen3:4b
node src/cli.js prune examples/local.js
```

In `examples/picks-tools.js` the model decides which tool to use next. Run it the same way.

**Claude.** The same agent, with paid API calls.

```bash
cd examples/real && npm install
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
node ../../src/cli.js prune support.js --max-cost 0.50
```

## Status

Early: version 0.1.

- `audit`, `prune`, `slim`, `facts`, `flaky` and `check` have been run on a real local model (Qwen3 4B).
- `slim` saves most on long results. On a 12,900 character page it cut Qwen3 from 3422 to 1422 tokens per run,
  with 20 of 20 answers right before and after. It tried 30 lines first, saw only 15 of 20 pass, and chose 100.
  Pages under 30 lines are not shortened.
- The Anthropic SDK (1.25.0) and the OpenAI SDK (7.83.0) have been tested against a stand-in for each API, not yet with
  real replies. The same goes for the Vercel AI SDK
  (`ai` 7.1.23 with `@ai-sdk/openai` 4.0.145 and `@ai-sdk/google` 4.0.150, and its Gateway).

Traces are plain files in `./.shorn/`. They contain your prompts and results as they are, secrets included,
so add that folder to your `.gitignore`.

More: [all options, costs and plans, replay, tracing without a client](docs/reference.md).

MIT license.
