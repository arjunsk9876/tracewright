import asyncio
import dataclasses
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import unittest.mock
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

os.environ["SHORN_CONFIG"] = str(Path(__file__).parent / "no-config.json")
from shorn import check, flaky, llm, prune, step, tool, trace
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


class Checking(Base):
    """An agent that is right or wrong in this order, and then stays as it was last."""

    def check(self, script, inputs=("q",), **options):
        script = list(script)
        baseline = [{"input": i, "passed": 5, "total": 5} for i in inputs]
        return check(lambda _: script.pop(0) if len(script) > 1 else script[0], inputs=inputs, passes=lambda answer, _: answer, baseline=baseline, dir=self.dir, **options)

    def test_a_broken_agent_fails_right_away(self):
        report = self.check([False])
        self.assertEqual([report["worse"], report["inputs"][0]["change"], report["reruns"]], [True, "worse", 5])

    def test_one_unlucky_run_is_tried_again(self):
        report = self.check([False, True])
        self.assertEqual([report["worse"], report["inputs"][0]["passed"], report["reruns"]], [False, 10, 15])

    def test_a_drop_that_holds_up_when_tried_again_fails(self):
        report = self.check([True, True, False, False, False, True, True, False])
        self.assertEqual([report["worse"], report["inputs"][0]["passed"], report["inputs"][0]["total"]], [True, 2, 10])

    def test_small_drops_on_many_inputs_add_up(self):
        report = self.check([n % 5 != 0 for n in range(121)], inputs=range(8))
        self.assertEqual({r["change"] for r in report["inputs"]}, {"unclear"})
        self.assertEqual([report["overall"]["change"], report["worse"]], ["worse", True])

    def test_tools_run_for_real_except_frozen_ones(self):
        ran, sent = [], []
        read = tool("read", lambda: ran.append("read") or True)
        send = tool("send", lambda: ran.append("send") or "sent")

        def agent(_):
            sent.append(send())
            return read()
        run, _, _ = self.record(lambda: agent("q"), meta={"input": "q"})
        options = {"inputs": ["q"], "passes": lambda answer, _: answer, "times": 2, "freeze": ["send"], "dir": self.dir}
        check(agent, recordings={'"q"': run}, **options)
        self.assertEqual([ran.count("read"), ran.count("send"), sent], [3, 1, ["sent"] * 3])
        check(agent, **options)
        self.assertEqual([ran.count("send"), sent[-1]], [1, None], "still not run without a recording")

    def test_a_failed_model_call_or_the_limit_is_not_a_worse_agent(self):
        @llm
        def ask():
            raise RuntimeError("429 rate limited")
        report = check(lambda _: ask(), inputs=["q"], passes=lambda *_: True, baseline=[{"input": "q", "passed": 5, "total": 5}], dir=self.dir)
        self.assertIn("429", report["stopped"])
        self.assertFalse(report["worse"])
        report = self.check([True], inputs=("a", "b"), max_reruns=7)
        self.assertEqual([report["stopped"], len(report["inputs"])], ["stopped after 7 reruns", 1])

    def test_using_more_tokens_is_reported_but_not_worse(self):
        fake = tool("big", lambda: True)
        baseline = [{"input": "q", "passed": 5, "total": 5, "tokens": 100}]
        with unittest.mock.patch("shorn.experiments._used", return_value=130):
            report = check(lambda _: fake(), inputs=["q"], passes=lambda answer, _: answer, baseline=baseline, dir=self.dir)
        self.assertEqual([report["worse"], report["inputs"][0]["moreTokens"]], [False, True])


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

    def test_audit_says_what_to_do(self):
        example = str(ROOT / "examples" / "agent.py")
        out = self.run_it("audit", example)
        self.assertIn("6 of 6 runs passed\nuses tools  2 of 2 values", out)
        self.assertRegex(out, r"what to do:\n  1\. cut 1 step and shorten 1 result.*\n       shorn prune ")
        report = json.loads(self.run_it("audit", example, "--json"))
        self.assertEqual(report["reruns"], sum(report[k]["reruns"] for k in ("flaky", "facts", "prune")))

        file = Path(self.dir) / "mine.py"
        file.write_text("""
from shorn import llm, tool
look = tool("look", lambda: {"capital": "Canberra"})
say = llm("say", lambda found: "It is Canberra.")
def agent(q): return say(look())
def passes(a, q): return "Canberra" in a
""")
        self.assertRegex(self.run_it("audit", str(file)), r"does not always use its tools for Canberra.*\n       shorn facts ")
        file.write_text("def agent(q): return 'no'\ndef passes(a, q): return q is None and a == 'yes'")
        out = self.run_it("audit", str(file), "--max-cost", "0.5")
        self.assertRegex(out, r"did not pass once in 3 runs.*\n       shorn show r-")
        self.assertNotIn("2/3", out)

    def test_check_baseline_exit_codes_and_ci(self):
        file, saved = Path(self.dir) / "mine.py", Path(self.dir) / "mine.baseline.json"

        def write(inputs, more=""):
            file.write_text(f"import os\ninputs = {inputs}\n{more}\ndef agent(q): return not os.environ.get('BROKEN')\ndef passes(a, q): return a")

        def shorn_check(*args, **env):
            clean = {k: v for k, v in os.environ.items() if k != "CI"}
            done = subprocess.run([sys.executable, "-m", "shorn", "check", str(file), "--dir", self.dir, *args], capture_output=True, text=True,
                                  env={**clean, "PYTHONPATH": str(ROOT / "src"), **env})
            return done.returncode, done.stdout + done.stderr
        write(["q"])
        code, out = shorn_check(CI="true")
        self.assertEqual([code, saved.exists()], [2, False], out)
        self.assertIn("no baseline", out)
        code, out = shorn_check()
        self.assertEqual(code, 0, out)
        self.assertIn(f"saved to {saved.resolve()}:", out)
        first = saved.read_text()
        self.assertEqual(json.loads(first), {"inputs": [{"input": "q", "passed": 5, "total": 5}]})
        self.assertEqual(shorn_check(CI="true")[0], 0)
        code, out = shorn_check(BROKEN="1")
        self.assertEqual([code, saved.read_text()], [1, first], "a failed check leaves the baseline alone")
        self.assertIn("WORSE  0 of 5 passed, was 5 of 5  q", out)

        write(["q", "new one"])
        code, out = shorn_check(CI="true")
        self.assertEqual(code, 2)
        self.assertIn("missing some inputs", out)
        self.assertEqual(shorn_check()[0], 0)
        self.assertEqual(len(json.loads(saved.read_text())["inputs"]), 2)
        self.assertEqual(shorn_check("--save", BROKEN="1")[0], 0)
        self.assertEqual(json.loads(saved.read_text())["inputs"][0]["passed"], 0)

        write(["q"], "freeze = ['send']")
        self.assertIn("frozen tools (send) return None", shorn_check()[1])
        write(["q"], "import not_installed")
        self.assertEqual(shorn_check()[0], 2, "a check file that does not load is not a worse agent")
        write([])
        code, out = shorn_check()
        self.assertEqual(code, 2, "nothing was checked")
        self.assertIn("inputs is empty", out)
        write(["q"], "if os.environ.get('QUIT') == 'load': raise SystemExit(0)")
        self.assertEqual(shorn_check(QUIT="load")[0], 2)
        file.write_text("import os, sys\ninputs = ['q']\ndef agent(q): return sys.exit(0) if os.environ.get('QUIT') else True\ndef passes(a, q): return a")
        self.assertEqual(shorn_check("--save")[0], 0)
        self.assertEqual(shorn_check(QUIT="agent")[0], 1, "an agent that quits has no answer")
        write(["q"])
        saved.write_text("{oops")
        code, out = shorn_check()
        self.assertEqual(code, 2)
        self.assertIn("damaged", out)

    def test_mistakes_are_explained(self):
        file = Path(self.dir) / "mine.py"
        self.assertIn("no such file", self.run_it("prune", str(file), ok=False))
        file.write_text("def agent(q): return q")
        self.assertIn("must have agent(input) and passes(answer, input)", self.run_it("record", str(file), ok=False))
        file.write_text("freeze = ['send']\ndef agent(q): return q\ndef passes(a, q): return True")
        self.assertIn("so do that yourself", self.run_it("prune", str(file), ok=False))


if __name__ == "__main__":
    unittest.main()
