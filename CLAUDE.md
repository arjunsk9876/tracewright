# Shorn

Finds out which steps an LLM agent does not need, by changing one and running the agent again. JavaScript in `src/`, a smaller Python
version in `python/`.

- Keep it simple. No dependencies in either version, no build step, no options nobody asked for.
- Both versions write the same run files and baselines, and use the same words in their output. A bug in one is often in the other too.
- Nothing may run a tool in `freeze`, in any test. Never replay a result that JSON cannot give back.
- A failed model call is not a worse agent: stop and say so.
- Tests must not need a key or the internet. `python/tests/server.py` stands in for the APIs.

```bash
npm test
cd python && PYTHONPATH=src python3 -m unittest discover -s tests    # needs the anthropic and openai packages to test those
node src/cli.js audit examples/agent.js                              # a fake model, costs nothing
```

`package.json` decides what goes to npm: only `src` and `viewer`.
