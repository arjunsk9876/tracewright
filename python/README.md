# shorn for Python

Find out which steps your LLM agent doesn't need. shorn changes one step, runs the agent again, and checks whether
the answer is still right.

This is a smaller sibling of the [JavaScript version](https://github.com/arjunsk9876/shorn). It runs on your machine: no account, no
dependencies, no telemetry. Needs Python 3.10 or newer.

| Question | Command |
| --- | --- |
| Where do I start? | `audit` |
| Which steps can I cut? | `prune` |
| Does it only work sometimes? Did my fix help? | `flaky` |
| Does it use its tools, or answer from memory? | `facts` |
| Did my change make it worse? | `check` |
| What happened in this run? | `show` |

## Use it on your agent

```bash
pip install "git+https://github.com/arjunsk9876/shorn#subdirectory=python"
```

It is not on PyPI yet.

Write a check file: some inputs, your agent, and how to tell a good answer.

```python
# check.py
from anthropic import Anthropic
from shorn import tool, wrap

client = wrap(Anthropic())          # records every model call. OpenAI() works too, and so do the async clients


@tool                               # records a tool
def search(query):
    ...                             # your code


inputs = ["How much is Pro?", "What does Team cost?"]


def agent(question):                # can be async
    reply = client.messages.create(
        model="claude-opus-5-6",
        max_tokens=4000,
        messages=[{"role": "user", "content": f"{question}\n\n{search(question)}"}],
    )
    return "".join(b.text for b in reply.content if b.type == "text")


def passes(answer, question):
    return ("$24" if "Pro" in question else "$58") in answer


models = ["claude-haiku-5-5"]       # optional: cheaper models for prune to try
freeze = ["send_email"]             # optional: tools that must never run during tests
```

```bash
shorn record check.py         # run it once per input
shorn audit check.py          # start here: runs the three below, and says what to do
shorn prune check.py
shorn flaky check.py
shorn facts check.py
```

> **Reruns can execute your tools.** They answer from the recording when they can, but run for real when the agent asks for something
> new. Wrap anything that sends, pays, writes or deletes with `@tool`, and list it in `freeze`. Reruns also make real model calls: they
> stop after about $1, or what you set with `--max-cost`. Models without a known price are not capped. Only Claude prices are built in.

To try it without an API key, clone the repository and run `shorn audit examples/agent.py` in this folder. The model in it is fake.
`examples/ollama.py` uses a real one on your own machine, for free.

## Does it use its tools?

An agent can look something up, and then answer from memory. The answer is right today, and wrong when the data changes. `facts` finds
that: it changes each number, name and date in the tool results, runs the agent again, and sees whether the answer follows.

```
What is the capital of Australia?
  answer: The capital is Canberra.
  IGNORED   Canberra from look_up, changed to Marlow: the answer still said Canberra in 3 of 3 runs
```

It also shows values your `passes` accepts although they are wrong, and numbers that no tool returned. The change is made on the way to
the agent: tools still answer from the recording. If the agent hands a changed value to another tool, that one runs for real, so list
tools that send or save something in `freeze`.

## Stop a worse agent from being merged

```bash
shorn check check.py
```

The first run saves how often each input passes to `check.baseline.json`. Commit that file. Later runs compare with it, and exit with 1
if the agent got worse, or 2 if that could not be told (no baseline in CI, a failed model call, the spending limit). `--save` accepts the
current results as the new baseline.

Everything runs for real here, tools too, except those in `freeze`. An input that passes less often is run again before it counts, so one
unlucky run does not fail the check. With 5 runs per input it catches big drops: use a higher `--times` for small ones.

```yaml
# .github/workflows/check.yml
on: pull_request
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with: { python-version: '3.12' }
      - run: pip install anthropic "git+https://github.com/arjunsk9876/shorn#subdirectory=python"
      - run: shorn check check.py --max-cost 0.50
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

Frozen tools answer from your latest recording, or with `None` without one. A CI machine has no recordings, so if your agent needs those
answers, save the baseline without them too: `shorn check check.py --save --dir "$(mktemp -d)"`.

## Good to know

- **Tools should return plain data:** dicts with text keys, lists, strings, numbers. A recording can't give back a dataclass or another
  object, so such a tool runs for real in every test, and the command tells you. Tuples come back as lists.
- **Other libraries:** `wrap()` also takes an `httpx` client, for libraries that let you pass one. For anything else, put `@llm` on a
  function of yours that calls the model and returns plain data.
- **Set a price** for other models in `~/.shorn/config.json`, in USD per 1M tokens:
  `{ "prices": { "my-model": { "input": 3, "output": 15 } } }`
- **In your own code:** `with trace("support") as run:` records a run, and `trace("support", replay=run.id)` gives the results back.
  Outside a run, `wrap()` and `@tool` change nothing.
- **Run files are the same** as in the JavaScript version, so its viewer shows them: `shorn ui`.
- Runs are kept in `./.shorn/`. They contain your prompts and results as they are, secrets included, so add that folder to your
  `.gitignore`.

## Status

Early. Tested with the `anthropic` (2.25.0 and 0.125.0) and `openai` (3.77.0 and 1.109.1) packages against a local stand-in for their
APIs, and with a real local model (Qwen3 4B in Ollama). Not yet with replies from Claude or OpenAI. Only in the JavaScript version so far: `slim`, `facts --fix`, `blame` and the viewer. Bedrock, Vertex and Google's
Gemini are not recorded.

MIT license.
