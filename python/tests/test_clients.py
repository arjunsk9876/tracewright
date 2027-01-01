"""With the real anthropic and openai packages, against a local stand-in for their APIs."""
import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path

os.environ["TRACEWRIGHT_CONFIG"] = str(Path(__file__).parent / "no-config.json")
try:
    import anthropic
    import openai
except ImportError:
    raise unittest.SkipTest("needs the anthropic and openai packages")

from server import Server
from tracewright import prune, tool, trace, wrap
from tracewright.experiments import call
from tracewright.store import load_run
from tracewright.watch import unwrapped

SCHEMA = {"type": "object", "properties": {"q": {"type": "string"}}}
CLAUDE = {"model": "claude-haiku-4-5", "max_tokens": 99, "tools": [{"name": "look_up", "description": "d", "input_schema": SCHEMA}]}
CHAT = {"model": "gpt-5", "tools": [{"type": "function", "function": {"name": "look_up", "parameters": SCHEMA}}]}
RESPONSES = {"model": "gpt-5", "tools": [{"type": "function", "name": "look_up", "parameters": SCHEMA, "strict": False}]}
ASK = [{"role": "user", "content": "How much is Pro?"}]


def agents(a, aa, o, ao, look):
    """The same agent, written in every way the clients offer: ask, look up, answer."""
    def answers(reply):
        return [{"role": "assistant", "content": reply.content}, {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": b.id, "content": look(**b.input)} for b in reply.content if b.type == "tool_use"]}]

    def claude():
        first = a.messages.create(messages=ASK, **CLAUDE)
        return a.messages.create(messages=ASK + answers(first), **CLAUDE).content[0].text

    async def claude_stream():
        async with aa.messages.stream(messages=ASK, **CLAUDE) as stream:
            first = await stream.get_final_message()
        async with aa.messages.stream(messages=ASK + answers(first), **CLAUDE) as stream:
            return "".join([text async for text in stream.text_stream])

    def claude_runner():
        @anthropic.beta_tool
        def look_up(q: str) -> str:
            """Look up.

            Args:
                q: what
            """
            return look(q=q)
        return a.beta.messages.tool_runner(**{**CLAUDE, "tools": [look_up]}, messages=ASK).until_done().content[0].text

    def chat():
        first = o.chat.completions.create(messages=ASK, **CHAT).choices[0].message
        found = [{"role": "tool", "tool_call_id": c.id, "content": look(**json.loads(c.function.arguments))} for c in first.tool_calls]
        chunks = o.chat.completions.create(messages=[*ASK, first, *found], stream=True, **CHAT)
        return "".join(c.choices[0].delta.content or "" for c in chunks)

    async def responses():
        first = await ao.responses.create(input=ASK, **RESPONSES)
        found = [{"type": "function_call_output", "call_id": c.call_id, "output": look(**json.loads(c.arguments))} for c in first.output]
        async with ao.responses.stream(input=[*ASK, *first.output, *found], **RESPONSES) as stream:
            return (await stream.get_final_response()).output_text
    return [claude, claude_stream, claude_runner, chat, responses]


class Clients(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = folder.name
        self.server = Server()
        self.addCleanup(self.server.close)
        url = self.server.url
        self.clients = [
            anthropic.Anthropic(api_key="secret-key", base_url=url, max_retries=1), anthropic.AsyncAnthropic(api_key="secret-key", base_url=url),
            openai.OpenAI(api_key="secret-key", base_url=f"{url}/v1"), openai.AsyncOpenAI(api_key="secret-key", base_url=f"{url}/v1")]
        self.ran = 0

    def look(self, q):
        self.ran += 1
        return "The Pro plan is $24 a month."

    def test_every_way_of_calling_is_recorded_replayed_and_pruned(self):
        bare = agents(*self.clients, self.look)
        recorded = agents(*map(wrap, self.clients), tool("look_up", self.look))
        loose = agents(*map(wrap, self.clients), self.look)
        for plain, agent, forgot in zip(bare, recorded, loose):
            with self.subTest(agent.__name__):
                self.assertEqual(call(plain), "It is $24.")
                with trace("t", dir=self.dir) as run:
                    self.assertEqual(call(agent), "It is $24.")
                spans = load_run(self.dir, run.id)["spans"]
                self.assertEqual([s["kind"] for s in spans], ["llm", "tool", "llm"])
                self.assertEqual([s["usage"] for s in spans if s["kind"] == "llm"], [{"input": 50, "output": 9, "cacheRead": 40}] * 2)
                self.assertFalse(any(s.get("partial") for s in spans))

                before = len(self.server.requests), self.ran
                with trace("t", dir=self.dir, replay=run.id):
                    self.assertEqual(call(agent), "It is $24.")
                self.assertEqual((len(self.server.requests), self.ran), before)

                report = prune(lambda _: agent(), runs=[run.id], passes=lambda answer, _: "$24" in answer, dir=self.dir, models=["small"], confirm=1)
                self.assertEqual([len(report["needed"]), report["removable"], len(report["cheaper"])], [3, [], 2], report)
                self.assertEqual(self.server.requests[-1]["body"]["model"], "small")

                with trace("t", dir=self.dir) as run:
                    call(forgot)
                self.assertEqual(unwrapped(load_run(self.dir, run.id)["spans"]), ["look_up"])
        self.assertNotIn("secret-key", "".join(f.read_text(encoding="utf-8") for f in (Path(self.dir) / "runs").iterdir()))

    def test_a_streamed_reply_nobody_needs_is_found(self):
        claude, _, chat, _ = map(wrap, self.clients)

        def agent(_):
            with claude.messages.stream(model="m", max_tokens=9, messages=[{"role": "user", "content": "chatter $24"}]) as stream:
                stream.get_final_message()
            with chat.chat.completions.stream(model="m", messages=[{"role": "user", "content": "chatter $24"}]) as stream:
                stream.get_final_completion()
            return claude.messages.create(model="m", max_tokens=9, messages=[{"role": "user", "content": "$24"}]).content[0].text
        with trace("t", dir=self.dir) as run:
            agent(0)
        report = prune(agent, runs=[run.id], passes=lambda answer, _: "$24" in answer, dir=self.dir)
        self.assertEqual([s["key"] for s in report["removable"]], ["llm messages.create #1", "llm chat.completions.create #1"])

    def test_errors_reach_your_code_and_retries_count_once(self):
        claude = wrap(self.clients[0])

        def agent():
            return claude.messages.create(model="m", max_tokens=9, messages=[{"role": "user", "content": "$9"}]).content[0].text
        self.server.fail_next = 1
        with trace("t", dir=self.dir) as run:
            self.assertEqual(agent(), "It is $9.")
        self.assertEqual([s["status"] for s in load_run(self.dir, run.id)["spans"]], ["error", "ok"])
        with trace("t", dir=self.dir, replay=run.id):
            agent()
        self.assertEqual(len(self.server.requests), 2)
        with trace("t", dir=self.dir) as run, self.assertRaises(anthropic.NotFoundError):
            claude.messages.create(model="bad", max_tokens=9, messages=ASK)
        self.assertEqual(load_run(self.dir, run.id)["spans"][0]["error"]["message"], "404 no such model")

    def test_parallel_calls_are_replayed(self):
        client = wrap(self.clients[3])

        async def agent():
            return await asyncio.gather(*[client.chat.completions.create(model="m", messages=[{"role": "user", "content": f"${n}"}]) for n in range(4)])
        with trace("t", dir=self.dir) as run:
            call(agent)
        with trace("t", dir=self.dir, replay=run.id):
            replies = call(agent)
        self.assertEqual([r.choices[0].message.content for r in replies], [f"It is ${n}." for n in range(4)])
        self.assertEqual(len(self.server.requests), 4)

    def test_wrap_takes_only_clients_and_only_once(self):
        with self.assertRaisesRegex(TypeError, "anthropic or openai"):
            wrap(object())
        client = wrap(self.clients[0])
        self.assertIs(wrap(client), client)
        self.assertIsInstance(client, anthropic.Anthropic)


if __name__ == "__main__":
    unittest.main()
