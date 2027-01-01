# tracewright for Python

Find out which steps your LLM agent doesn't need. tracewright changes one step, runs the agent again, and checks whether
the answer is still right.

This is a smaller sibling of the [JavaScript version](https://github.com/arjunsk9876/tracewright). It runs on your machine: no account, no
dependencies, no telemetry. Needs Python 3.10 or newer.

| Question | Command |
| --- | --- |
| Which steps can I cut? | `prune` |
| Does it only work sometimes? Did my fix help? | `flaky` |
| What happened in this run? | `show` |

## Use it on your agent

```bash
pip install "git+https://github.com/arjunsk9876/tracewright#subdirectory=python"
```

It is not on PyPI. The package called `tracewright` there is another project.

Write a check file: some inputs, your agent, and how to tell a good answer.

```python
# check.py
from anthropic import Anthropic
from tracewright import tool, wrap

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
tracewright record check.py         # run it once per input
tracewright prune check.py
tracewright flaky check.py
```

> **Reruns can execute your tools.** They answer from the recording when they can, but run for real when the agent asks for something
> new. Wrap anything that sends, pays, writes or deletes with `@tool`, and list it in `freeze`. Reruns also make real model calls: they
> stop after about $1, or what you set with `--max-cost`. Models without a known price are not capped. Only Claude prices are built in.

To try it without an API key, run `tracewright prune examples/agent.py` in a clone of this folder. The model in it is fake.

## Good to know

- **Tools should return plain data:** dicts with text keys, lists, strings, numbers. A recording can't give back a dataclass or another
  object, so such a tool runs for real in every test, and the command tells you. Tuples come back as lists.
- **Other libraries:** `wrap()` also takes an `httpx` client, for libraries that let you pass one. For anything else, put `@llm` on a
  function of yours that calls the model and returns plain data.
- **Set a price** for other models in `~/.tracewright/config.json`, in USD per 1M tokens:
  `{ "prices": { "my-model": { "input": 3, "output": 15 } } }`
- **In your own code:** `with trace("support") as run:` records a run, and `trace("support", replay=run.id)` gives the results back.
  Outside a run, `wrap()` and `@tool` change nothing.
- **Run files are the same** as in the JavaScript version, so its viewer shows them: `tracewright ui`.
- Runs are kept in `./.tracewright/`. They contain your prompts and results as they are, secrets included, so add that folder to your
  `.gitignore`.

## Status

Early. Tested with the `anthropic` (2.25.0 and 0.125.0) and `openai` (3.77.0 and 1.109.1) packages against a local stand-in for their
APIs, not yet with real replies. Only in the JavaScript version so far: `audit`, `slim`, `facts`, `check`, `blame` and the viewer. Bedrock, Vertex and Google's
Gemini are not recorded.

MIT license.
