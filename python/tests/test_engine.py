import asyncio
import dataclasses
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

os.environ["SHORN_CONFIG"] = str(Path(__file__).parent / "no-config.json")
from shorn import flaky, llm, prune, step, tool, trace
from shorn.experiments import compare_rates, silent
from shorn.store import load_run

ROOT = Path(__file__).parent.parent


@dataclasses.dataclass
class Found:
    text: str


class Base(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = folder.name

    def record(self, fn, **options):
        with trace("test", dir=self.dir, **options) as run:
            result = fn()
        return run.id, result, load_run(self.dir, run.id)["spans"]


class Recording(Base):
    def test_outside_a_run_nothing_changes(self):
        @tool
        def double(n):
            """Doubles."""
            return n * 2
        self.assertEqual([double(2), double.__name__, double.__doc__], [4, "double", "Doubles."])
        self.assertFalse((Path(self.dir) / "runs").exists())

    def test_replay_gives_results_back_and_runs_what_changed(self):
        ran = []
        look = tool("look", lambda q, deep=False: ran.append(q) or {"found": q})
        outer = step("outer", lambda q: look(q, deep=True)["found"])
        run, _, spans = self.record(lambda: outer("a") + look("b")["found"])
        self.assertEqual([(s["name"], s["parent"], s["input"]) for s in spans], [("outer", None, ["a"]), ("look", "s0", ["a", {"deep": True}]), ("look", None, ["b"])])
        ran.clear()
        _, result, spans = self.record(lambda: outer("a") + look("c")["found"], replay=run)
        self.assertEqual([result, ran], ["ac", ["c"]])
        self.assertEqual(spans[2]["replayMiss"], "input changed")
        ran.clear()
        self.record(lambda: outer("a") + look("b")["found"], replay=run, from_step=2)
        self.assertEqual(ran, ["b"])

    def test_async_steps_keep_their_place_and_can_change_order(self):
        ran = []

        @tool
        async def look(n):
            await asyncio.sleep(0.01 * (3 - n))
            ran.append(n)
            return n

        @step
        async def both():
            return await asyncio.gather(look(1), look(2))
        run, result, spans = self.record(lambda: asyncio.run(both()))
        self.assertEqual([result, [s["parent"] for s in spans]], [[1, 2], [None, "s0", "s0"]])

        async def many(order):
            return await asyncio.gather(*[look(n) for n in order])
        run, _, _ = self.record(lambda: asyncio.run(many([0, 1, 2])))
        ran.clear()
        _, result, _ = self.record(lambda: asyncio.run(many([2, 0, 1])), replay=run)
        self.assertEqual([result, ran], [[2, 0, 1], []])

    def test_errors_are_recorded_and_raised(self):
        @tool
        def broken():
            raise KeyError("x")
        with self.assertRaises(KeyError):
            self.record(broken)
        run = load_run(self.dir, next((Path(self.dir) / "runs").iterdir()).stem)
        self.assertEqual([run["status"], run["spans"][0]["status"], run["spans"][0]["error"]["name"]], ["error", "error", "KeyError"])

    def test_results_that_json_cannot_give_back_are_never_replayed(self):
        for value in (Found("x"), {1: "x"}, {"at": Path("x")}, float("nan")):
            ran = []
            look = tool("look", lambda value=value: ran.append(1) or value)
            run, _, spans = self.record(look)
            self.assertTrue(spans[0]["lossy"], value)
            self.record(look, replay=run)
            self.assertEqual(len(ran), 2)

    def test_objects_look_the_same_every_time(self):
        class Db:
            pass
        look = tool("look", lambda db: 1)
        hashes = {self.record(lambda: look(Db()))[2][0]["inputHash"] for _ in range(2)}
        self.assertEqual(len(hashes), 1)

    def test_odd_text_survives_the_file(self):
        text = "a\u2028b\x85c \ud800 \U0001f600"
        look = tool("look", lambda: text)
        run, _, _ = self.record(look)
        self.assertEqual(self.record(look, replay=run)[1], text)


DOCS = "".join(f"Line {i} is about something else.\n" for i in range(30))


def make_agent(calls, threads=False):
    look = tool("look", lambda q: calls.append("look") or f"{DOCS}The price is $24.\n{DOCS}")
    news = tool("news", lambda q: calls.append("news") or "nothing new")
    send = tool("send", lambda text: calls.append("send") or "sent")

    @llm
    def ask(prompt):
        return "It is $24." if "$24" in prompt else "I do not know."

    def agent(question):
        if threads:
            with ThreadPoolExecutor(1) as pool:
                found, other = pool.submit(look, question).result(), pool.submit(news, question).result()
        else:
            found, other = look(question), news(question)
        answer = ask(f"{found} {other}")
        send(answer)
        return answer
    return agent


def passes(answer, _):
    return "$24" in answer


class Experiments(Base):
    def recorded(self, agent, value="How much?"):
        with trace("test", dir=self.dir, meta={"input": value}, _threads=True) as run:
            agent(value)
        return run.id

    def test_prune_finds_what_is_not_needed_and_never_runs_frozen_tools(self):
        for threads in (False, True):
            calls = []
            agent = make_agent(calls, threads)
            run = self.recorded(agent)
            calls.clear()
            report = prune(agent, runs=[run], passes=passes, dir=self.dir, freeze=["send"])
            self.assertEqual([s["name"] for s in report["removable"]], ["news"])
            self.assertEqual([s["name"] for s in report["needed"]], ["look", "ask"])
            self.assertEqual([(s["name"], s["enough"][0]["output"]) for s in report["trimmed"]], [("look", "The price is $24.\n")])
            self.assertEqual(report["confirmed"], {"runs": 3, "passed": 3, "applied": 3})
            self.assertEqual([calls, report.get("realTools")], [[], None], "tools answer from the recording")

    def test_prune_needs_a_run_that_passes(self):
        def agent(_):
            raise RuntimeError("no")
        with self.assertRaises(RuntimeError):
            self.recorded(agent)
        run = next((Path(self.dir) / "runs").iterdir()).stem
        self.assertIn("RuntimeError: no", prune(agent, runs=[run], passes=passes, dir=self.dir)["reason"])

    def test_the_rerun_limit_stops_it(self):
        agent = make_agent([])
        report = prune(agent, runs=[self.recorded(agent)], passes=passes, dir=self.dir, max_reruns=2)
        self.assertEqual([report["stopped"], report["reruns"]], ["stopped after 2 reruns", 2])

    def test_a_frozen_tool_that_cannot_be_replayed_stops_everything(self):
        send = tool("send2", lambda: Found("x"))
        run = self.recorded(lambda _: send())
        with self.assertRaisesRegex(ValueError, "send2 is in freeze, but returns a Found"):
            flaky(lambda _: send(), runs=[run], passes=passes, dir=self.dir, freeze=["send2"])

    def test_flaky_counts_and_asks_the_model_again(self):
        asked = []
        ask = llm("ask", lambda q: asked.append(q) or ("$24" if len(asked) % 2 else "?"))
        look = tool("look", lambda q: "same")

        async def agent(q):
            look(q), look(q)
            return ask(q)
        with trace("test", dir=self.dir, meta={"input": "q"}) as run:
            asyncio.run(agent("q"))
        report = flaky(agent, runs=[run.id], passes=passes, dir=self.dir, times=4)
        [result] = report["inputs"]
        self.assertEqual([len(result["passed"]), len(result["failed"]), len(asked)], [2, 2, 5])
        self.assertEqual([result["repeats"]["runs"], result["repeats"]["tools"]], [4, ["look"]])
        self.assertNotIn("realTools", report)

    def test_tools_that_ran_for_real_are_reported(self):
        count = iter(range(99))
        look = tool("look", lambda n: n)
        run = self.recorded(lambda _: look(next(count)))
        report = flaky(lambda _: look(next(count)), runs=[run], passes=lambda *_: True, dir=self.dir, times=2)
        [real] = report["realTools"]
        self.assertEqual([real["name"], real["calls"], real["reason"], real["recorded"]], ["look", 2, "called with something new", [0]])

    def test_threads_outside_a_test_are_left_alone(self):
        look = tool("look", lambda: 1)
        with trace("test", dir=self.dir) as run:
            t = threading.Thread(target=look)
            t.start()
            t.join()
        self.assertEqual(load_run(self.dir, run.id)["spans"], [])

    def test_silent_keeps_the_shape(self):
        reply = {"id": "m", "content": [{"type": "text", "text": "hi"}, {"type": "text", "text": '{"n": 4}'}, {"type": "tool_use", "id": "t"}], "stop_reason": "tool_use"}
        self.assertEqual(silent(reply), {"id": "m", "content": [{"type": "text", "text": ""}, {"type": "text", "text": '{"n": 0}'}], "stop_reason": "end_turn"})

    def test_compare_rates(self):
        rates = [((5, 5), (5, 5)), ((5, 5), (3, 5)), ((1, 10), (9, 10)), ((9, 10), (1, 10))]
        found = [compare_rates({"passed": a, "total": b}, {"passed": c, "total": d}) for (a, b), (c, d) in rates]
        self.assertEqual(found, ["same", "unclear", "better", "worse"])


class Command(Base):
    def run_it(self, *args, ok=True):
        done = subprocess.run([sys.executable, "-m", "shorn", *args, "--dir", self.dir], capture_output=True, text=True, encoding="utf-8",
                              env={**os.environ, "PYTHONPATH": str(ROOT / "src"), "PYTHONIOENCODING": "utf-8"})
        self.assertEqual(done.returncode == 0, ok, done.stderr)
        return done.stdout if ok else done.stderr

    def test_the_example_from_start_to_end(self):
        example = str(ROOT / "examples" / "agent.py")
        out = self.run_it("prune", example)
        for line in ("not needed   tool search_news", "1% of its result was enough", "6 of 6 fresh runs passed"):
            self.assertIn(line, out)
        report = json.loads(self.run_it("flaky", example, "--times", "2", "--json"))
        self.assertEqual([len(r["passed"]) for r in report["inputs"]], [2, 2])
        self.assertIn("last time 2 of 2: no change", self.run_it("flaky", example, "--times", "2"))
        self.assertIn("tool search_docs", self.run_it("show"))
        self.assertIn('"Pro"', self.run_it("show", "--step", "1").replace("Team", "Pro"))

    def test_recordings_from_when_it_was_called_tracewright_still_open(self):
        with trace("old", dir=str(Path(self.dir) / ".tracewright")):
            pass
        env = {k: v for k, v in os.environ.items() if k != "SHORN_DIR"}
        show = subprocess.run([sys.executable, "-m", "shorn", "show"], cwd=self.dir, capture_output=True, text=True, env={**env, "PYTHONPATH": str(ROOT / "src")})
        self.assertTrue(show.stdout.startswith("old "), show.stderr)

    def test_mistakes_are_explained(self):
        file = Path(self.dir) / "mine.py"
        self.assertIn("no such file", self.run_it("prune", str(file), ok=False))
        file.write_text("def agent(q): return q")
        self.assertIn("must have agent(input) and passes(answer, input)", self.run_it("record", str(file), ok=False))
        file.write_text("freeze = ['send']\ndef agent(q): return q\ndef passes(a, q): return True")
        self.assertIn("so do that yourself", self.run_it("prune", str(file), ok=False))


if __name__ == "__main__":
    unittest.main()
