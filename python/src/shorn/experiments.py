"""
Experiments on recorded runs: rerun an agent with some step results changed, and see whether the answer still passes.
The agent is called as agent(input) and checked with passes(answer, input). Both can be async.
"""
import asyncio
import copy
import inspect
import json
import math
import re

from .clients import MODEL_CALLS
from .engine import replayable, trace
from .plain import dumps, to_plain
from .store import default_dir, must_load
from .usage import cost_of, own_prices, total_tokens
from .watch import Watch, guard_frozen

MAX_COST, MAX_RERUNS = 1, 200
_loop = None


def call(fn, *args):
    """Call a function that may be async. Always on the same event loop, since async clients belong to one."""
    global _loop
    try:
        result = fn(*args)
        if not inspect.isawaitable(result):
            return result
        if _loop is None or _loop.is_closed():
            _loop = asyncio.new_event_loop()

        async def wait():
            return await result
        return _loop.run_until_complete(wait())
    except SystemExit as err:  # would end shorn too, and exit code 0 would look like a passed check
        raise RuntimeError(f"your code called sys.exit({'' if err.code is None else repr(err.code)})") from err


class LimitReached(Exception):
    """Ends an experiment early. Results so far still stand."""


class Meter:
    """Counts reruns, model spend and real tool runs across one experiment, and stops it at the limits."""

    def __init__(self, max_cost, max_reruns):
        self.max_cost, self.max_reruns = max_cost, max_reruns
        self.reruns = self.spent = self.unpriced = 0
        self.watch = Watch()

    def start(self):
        if self.spent >= self.max_cost:
            raise LimitReached(f"stopped at the ${self.max_cost:g} spending limit")
        if self.reruns >= self.max_reruns:
            raise LimitReached(f"stopped after {self.max_reruns} reruns")
        self.reruns += 1

    def add(self, run_id, spans, base=None):
        for s in spans:
            if s["kind"] != "llm" or s.get("replayed") or s.get("overridden"):
                continue
            if s.get("cost") is not None:
                self.spent += s["cost"]
            elif s.get("status") != "error":
                self.unpriced += 1
        if base:  # without a recording, tools are meant to run
            self.watch.add(run_id, spans, base)

    def totals(self):
        return {"reruns": self.reruns, "spent": self.spent, "unpriced": self.unpriced, **self.watch.report()}


def api_error(spans):
    """A model call that failed: a bad key or a rate limit says nothing about the agent."""
    return next(((s.get("error") or {}).get("message") for s in spans if s["kind"] == "llm" and s.get("status") == "error"), None)


def by_key(run):
    """Steps named so the same one can be found in another run: "tool fetch_page #2"."""
    seen, keys = {}, {}
    for s in run["spans"]:
        name = f"{s['kind']} {s['name']}"
        seen[name] = seen.get(name, 0) + 1
        keys[f"{name} #{seen[name]}"] = s
    return keys


class Rerunner:
    """Reruns the agent on the input of one recorded run."""

    def __init__(self, agent, base, *, passes, folder, tries, freeze, label, meter):
        guard_frozen(base["spans"], freeze)
        self.agent, self.base, self.passes, self.folder = agent, base, passes, folder
        self.freeze, self.label, self.meter = freeze, label, meter
        self.input = base["meta"].get("input")
        self.memos = [self._recorded() for _ in range(tries)]

    def _recorded(self):
        """Tools answer from the recording even when the agent calls them in another order."""
        parents = {s.get("parent") for s in self.base["spans"]}
        seen, memo = {}, {}
        for s in self.base["spans"]:
            if s["kind"] == "llm" or not s.get("inputHash"):
                continue
            key = (s["kind"], s["name"], s["inputHash"])
            nth = seen.get(key, 0)
            seen[key] = nth + 1
            if s["id"] not in parents and replayable(s, s["kind"], s["name"]):
                memo[(*key, nth)] = s
        return memo

    def _run(self, **changes):
        self.meter.start()
        t = trace(
            self.base["name"], dir=self.folder, replay=self.base, meta={"input": self.input, self.label: self.base["id"]},
            _freeze=self.freeze, _threads=True, **changes,
        )
        ok, error, answer = False, None, None
        try:
            with t:
                answer = call(self.agent, copy.deepcopy(self.input))
            ok = bool(call(self.passes, answer, self.input))
        except Exception as err:  # a crash is a failed run
            error = err
        spans = must_load(self.folder, t.id)["spans"]
        self.meter.add(t.id, spans, self.base)
        guard_frozen(spans, self.freeze)
        return {"ok": ok, "id": t.id, "spans": spans, "error": error, "answer": answer}

    def attempt(self, swap, models=None):
        """
        Once per try, with these changes, by step number. Calls already made by an earlier rerun are reused, but never
        between tries: those exist to ask a varying model again.
        """
        for memo in self.memos:
            result = self._run(_swap=swap, _models=models, _memo=memo)
            if not result["ok"]:
                return result

            # A changed result can send the agent down another path, where a change never happens. Passing then proves nothing.
            def applied(changes, flag):
                return all(any(x["seq"] == seq and x.get(flag) and x["kind"] == s["kind"] and x["name"] == s["name"] for x in result["spans"])
                           for seq, s in (changes or {}).items())
            if not applied(swap, "overridden") or not applied(models, "remodeled"):
                return {**result, "ok": False, "unreached": True}
        return result

    def sample(self, times, swap=None, models=None, edit=None, until_pass=False, on_run=None):
        """Run with every model call made again. Changes are named like "tool search #1", since steps can come in another order."""
        out = {"passed": [], "failed": [], "applied": 0}
        for _ in range(times):
            result = self._run(_swap=swap, _models=models, _memo=self._recorded(), _fresh=True, _by_occurrence=True, _edit=edit)
            error = None if result["ok"] else api_error(result["spans"])
            if error:
                raise LimitReached(f"a model call failed: {error}")
            out["passed" if result["ok"] else "failed"].append(result["id"])
            reached = by_key(result)
            out["applied"] += all(reached.get(k, {}).get("overridden") for k in swap or {}) and all(reached.get(k, {}).get("remodeled") for k in models or {})
            if on_run:
                on_run(result)
            if until_pass and result["ok"]:
                break
        return out


def is_repeat(spans, s):
    """Did this run already make the same tool call, and get the same result?"""
    return s["kind"] == "tool" and any(
        x["seq"] < s["seq"] and x["kind"] == "tool" and x["name"] == s["name"] and x.get("inputHash") == s.get("inputHash")
        and x.get("output") == s.get("output") for x in spans)


def _used(spans):
    return sum(total_tokens(s.get("usage") or s.get("cachedUsage")) for s in spans)


def _use(reruns):
    """What [(run id, spans)] used: tokens per run if any were reported, and how many runs repeated a tool call."""
    out, tokens = {}, [_used(spans) for _, spans in reruns]
    if any(tokens):
        out["tokens"] = tokens
    wasteful = [(r, [s["name"] for s in spans if is_repeat(spans, s)]) for r, spans in reruns]
    wasteful = [(r, names) for r, names in wasteful if names]
    if wasteful:
        out["repeats"] = {"runs": len(wasteful), "tools": list(dict.fromkeys(n for _, names in wasteful for n in names)), "example": wasteful[0][0]}
    return out


def flaky(agent, *, runs, passes, dir=None, times=5, freeze=(), max_cost=MAX_COST, max_reruns=MAX_RERUNS, on_run=None):
    """How often does the agent pass? Models are asked again, tools answer from the recording."""
    folder, meter = str(dir or default_dir()), Meter(max_cost, max_reruns)
    inputs, stopped = [], None
    for run_id in runs:
        base = must_load(folder, run_id)
        result = {"run": run_id, "input": base["meta"].get("input"), "passed": [], "failed": []}
        inputs.append(result)

        def note(r):
            result["passed" if r["ok"] else "failed"].append(r["id"])
            if on_run:
                on_run(r["ok"], r["id"])
        try:
            Rerunner(agent, base, passes=passes, folder=folder, tries=1, freeze=freeze, label="flaky", meter=meter).sample(times, on_run=note)
        except LimitReached as err:
            stopped = str(err)
        result.update(_use([(r, must_load(folder, r)["spans"]) for r in result["passed"] + result["failed"]]))
        if stopped:
            break
    return {"inputs": inputs, **meter.totals(), **({"stopped": stopped} if stopped else {})}


# --- results with nothing in them ---

NOT_TEXT = ("tool_use", "function_call", "thinking", "redacted_thinking", "reasoning")


def empty(v):
    """Same shape, no content: what a step would look like if it had found nothing."""
    if isinstance(v, dict):
        return {k: empty(x) for k, x in v.items()}
    return None if v is None else type(v)()


def _hush(text):
    """JSON stays JSON, so an agent that parses the reply gets empty values, not a crash."""
    if not re.match(r"\s*[{\[]", text):
        return ""
    try:
        return json.dumps(empty(json.loads(text)))
    except ValueError:
        return ""


def silent(v, key=None):
    """A model reply that says nothing. Ids, roles and stop reasons stay; text goes, and so do requests to call tools."""
    if isinstance(v, str):
        return _hush(v) if key in ("text", "content", "output_text", "arguments") else v
    if isinstance(v, list):
        return [silent(x) for x in v if not (isinstance(x, dict) and x.get("type") in NOT_TEXT)]
    if not isinstance(v, dict):
        return v
    out = {k: silent(x, k) for k, x in v.items() if k != "tool_calls"}
    if out.get("stop_reason") == "tool_use":
        out["stop_reason"] = "end_turn"
    if out.get("finish_reason") == "tool_calls":
        out["finish_reason"] = "stop"
    return out


def _silent_chunks(chunks):
    """The same for a stream: every event that opens or closes the reply stays, since clients fail without those."""
    dropped, out = set(), []  # dropped: positions of the blocks that are gone
    for c in chunks:
        at = c.get("index", c.get("output_index"))
        if (c.get("content_block") or c.get("item") or {}).get("type") in NOT_TEXT:
            dropped.add(at)
        if at is None or at not in dropped:
            out.append(silent({**c, "delta": ""} if isinstance(c.get("delta"), str) else c))
    return out


def _blank(s):
    if s["kind"] != "llm":
        return {"kind": s["kind"], "name": s["name"], "output": empty(s.get("output"))}
    stream = {"stream": True, "chunks": _silent_chunks(s["chunks"])} if s.get("stream") else {}
    return {"kind": "llm", "name": s["name"], "output": silent(s.get("output"), "text"), **stream}


# --- results with parts left out ---

TRIM_MIN_CHARS = 400  # smaller results are not worth it
TRIM_MAX_RERUNS = 24


def _size(v):
    return len(json.dumps(v, ensure_ascii=False))


def _pieces(v):
    """Split a value into parts that can be left out, at its largest list or text: (parts, build) or None."""
    if isinstance(v, str):
        parts = [p for p in re.split(r"(?<=\n)|(?<=[.!?]\s)", v) if p]
        return (parts, "".join) if len(parts) > 1 else None
    if isinstance(v, list) and len(v) > 1:
        return v, list
    if not v or not isinstance(v, (dict, list)):
        return None
    key = max(v if isinstance(v, dict) else range(len(v)), key=lambda k: _size(v[k]))
    inner = _pieces(v[key])
    if not inner:
        return None

    def build(kept):
        out = copy.copy(v)
        out[key] = inner[1](kept)
        return out
    return inner[0], build


def _work(spans):
    """Model and tool calls in a run. More of them after a cut means the agent worked around it."""
    return sum(1 for s in spans if s["kind"] in ("llm", "tool"))


class Case:
    """One recorded run, with the changes accepted so far."""

    def __init__(self, base, rerunner):
        self.base, self.rerunner = base, rerunner
        self.keys = by_key(base)
        self.swap, self.models = {}, {}
        self.spans = base["spans"]  # of the latest accepted rerun
        self.steps = _work(base["spans"])

    def try_cut(self, swap):
        """Passing by doing more work does not count: the agent needed what was cut."""
        result = self.rerunner.attempt(swap)
        if result["ok"] and _work(result["spans"]) > self.steps:
            return {**result, "ok": False, "extraSteps": True}
        return result

    def accept(self, swap, spans):
        self.swap, self.spans, self.steps = swap, spans, _work(spans)

    def trim(self, s):
        """Shrink one result by leaving out halves, then quarters, and so on, while the answer passes."""
        found = _pieces(s["output"])
        if not found:
            return None
        parts, build = found
        kept, left = [True] * len(parts), TRIM_MAX_RERUNS

        def remaining():
            return build([p for p, k in zip(parts, kept) if k])

        def reduce(start, end):
            nonlocal left
            if left <= 0:
                return
            left -= 1
            before, kept[start:end] = kept[start:end], [False] * (end - start)
            swap = {**self.swap, s["seq"]: {"kind": s["kind"], "name": s["name"], "output": remaining()}}
            result = self.try_cut(swap)
            if result["ok"]:
                return self.accept(swap, result["spans"])
            kept[start:end] = before
            if end - start > 1:
                mid = (start + end) // 2
                reduce(start, mid)
                reduce(mid, end)
        mid = len(parts) // 2
        reduce(0, mid)
        reduce(mid, len(parts))
        return {"ratio": _size(remaining()) / _size(s["output"]), "enough": remaining()}


def prune(agent, *, runs, passes, dir=None, tries=1, freeze=(), trim=True, models=(), confirm=3,
          max_cost=MAX_COST, max_reruns=MAX_RERUNS, on_step=None):
    """
    Find what passing runs can do without:
      removable  steps whose result can be emptied
      trimmed    steps that are needed, but return more than the answer uses
      cheaper    model calls that still pass on one of `models`
    Every accepted change stays while the next is tested, so the report is safe *together*. Names in `freeze` never run.
    """
    folder, meter, prices = str(dir or default_dir()), Meter(max_cost, max_reruns), own_prices()
    say = on_step or (lambda step: None)
    cases = []
    for run_id in runs:
        base = must_load(folder, run_id)
        cases.append(Case(base, Rerunner(agent, base, passes=passes, folder=folder, tries=tries, freeze=freeze, label="prune", meter=meter)))
    report = {"removable": [], "needed": [], "untested": [], "trimmed": [], "cheaper": [], "saved": {}, "inputs": len(cases)}
    dropped = set()  # (run, step) that is removed, or inside something removed

    def per_run():
        """What a run uses on average: as recorded, or in the latest accepted rerun. Measured, not guessed."""
        spans = [s for c in cases for s in c.spans]
        cost = sum(s["cost"] if s.get("cost") is not None else cost_of(prices, s.get("model"), s.get("usage") or s.get("cachedUsage")) or 0 for s in spans)
        return {"tokens": _used(spans) / len(cases), "cost": cost / len(cases)}

    def stage(name, work):
        start = per_run()
        try:
            work()
        finally:
            end = per_run()
            report["saved"][name] = {k: start[k] - end[k] for k in start}

    keys = list(dict.fromkeys(k for c in cases for k in c.keys))

    def uses_of(key):
        uses = [(c, c.keys[key]) for c in cases if key in c.keys]
        return [(c, s) for c, s in uses if (c.base["id"], s["id"]) not in dropped and s["name"] not in freeze and replayable(s, s["kind"], s["name"])]

    def describe(key, s):
        return {"key": key, "kind": s["kind"], "name": s["name"], "seq": s["seq"]}

    def drop_steps():
        for key in keys:
            uses = uses_of(key)
            if not uses:
                continue
            accepted = []
            for c, s in uses:
                swap = {**c.swap, s["seq"]: _blank(s)}
                last = c.try_cut(swap)
                if not last["ok"]:
                    break
                accepted.append((c, s, swap, last["spans"]))
            info = {**describe(key, uses[0][1]), **({"extraSteps": True} if last.get("extraSteps") else {})}
            if not last["ok"]:
                error = api_error(last["spans"])
                verdict = "error" if error else "untested" if last.get("unreached") else "needed"
                # Emptying a repeated call often fails, since the model just asks again. The repeat is still waste.
                if all(is_repeat(c.base["spans"], s) for c, s in uses):
                    info["repeated"] = True
                if error:
                    info["error"] = error
                report["needed" if verdict == "needed" else "untested"].append(info)
                say({**info, "verdict": verdict})
                continue
            for c, s, swap, spans in accepted:
                c.accept(swap, spans)
                inside = {s["id"]}
                for x in c.base["spans"]:
                    if x.get("parent") in inside:
                        inside.add(x["id"])
                dropped.update((c.base["id"], x) for x in inside)
            report["removable"].append({**info, "ms": sum(s["end"] - s["start"] for _, s in uses) / len(uses)})
            say({**info, "verdict": "not needed"})

    def trim_steps():
        for key in keys:
            uses = [(c, s) for c, s in uses_of(key) if s["kind"] != "llm" and _size(s["output"]) >= TRIM_MIN_CHARS
                    and not any(x.get("parent") == s["id"] for x in c.base["spans"])]
            if not uses:
                continue
            say({**describe(key, uses[0][1]), "verdict": "trimming"})
            found = [(c, t) for c, s in uses if (t := c.trim(s))]
            # The input that needs the most decides.
            used = max((t["ratio"] for _, t in found), default=1)
            if used > 0.8:
                continue
            info = {**describe(key, uses[0][1]), "used": used, "enough": [{"input": c.base["meta"].get("input"), "output": t["enough"]} for c, t in found]}
            report["trimmed"].append(info)
            say({**info, "verdict": "too big"})

    def try_models():
        for key in keys:
            uses = [(c, s) for c, s in uses_of(key) if s["name"] in MODEL_CALLS]
            if not uses:
                continue
            first = uses[0][1]

            def price(model):
                return cost_of(prices, model, first.get("usage") or first.get("cachedUsage"))
            today = price(first.get("model"))
            options = [m for m in models if m != first.get("model") and not (today is not None and price(m) is not None and price(m) >= today)]
            for model in sorted(options, key=lambda m: price(m) or 0):
                accepted = []
                for c, s in uses:
                    last = c.rerunner.attempt(c.swap, {s["seq"]: {"kind": s["kind"], "name": s["name"], "model": model}})
                    if not last["ok"]:
                        break
                    accepted.append((c, s, last["spans"]))
                info = {**describe(key, first), "from": first.get("model"), "to": model}
                if not last["ok"]:
                    error = api_error(last["spans"])
                    say({**info, "verdict": "error" if error else "needs more", "error": error})
                    continue
                for c, s, spans in accepted:
                    # Keep the cheaper model's own answer for the tests that follow.
                    c.swap = {**c.swap, s["seq"]: next(x for x in spans if x["seq"] == s["seq"])}
                    c.models[s["seq"]] = {"kind": s["kind"], "name": s["name"], "model": model}
                    c.spans = spans
                report["cheaper"].append(info)
                say({**info, "verdict": "cheaper ok"})
                break

    def confirm_all():
        """The search reuses recorded replies and accepts one lucky pass. This does neither."""
        def sample(changed):
            passed = applied = 0
            for c in cases:
                swap = {k: c.swap[s["seq"]] for k, s in c.keys.items() if s["seq"] in c.swap and s["seq"] not in c.models}
                model = {k: c.models[s["seq"]] for k, s in c.keys.items() if s["seq"] in c.models}
                result = c.rerunner.sample(confirm, swap, model) if changed else c.rerunner.sample(confirm)
                passed += len(result["passed"])
                applied += result["applied"]
            return passed, applied
        total = confirm * len(cases)
        say({"verdict": "final check", "runs": total})
        passed, applied = sample(True)
        report["confirmed"] = {"runs": total, "passed": passed, "applied": applied}
        if passed < total:  # is it the cuts, or does the original agent fail as often?
            report["confirmed"]["original"] = sample(False)[0]

    report["before"] = per_run()
    try:
        for c in cases:
            first = c.rerunner.attempt({})
            if not first["ok"]:
                why = api_error(first["spans"]) or (f"{type(first['error']).__name__}: {first['error']}" if first["error"] else None)
                report["reason"] = f"run {c.base['id']} does not pass when rerun unchanged{f': {why}' if why else ''}"
                return {**report, **meter.totals()}
        stage("drop", drop_steps)
        if trim:
            stage("trim", trim_steps)
        if models:
            stage("models", try_models)
        if confirm and (report["removable"] or report["trimmed"] or report["cheaper"]):
            confirm_all()
    except LimitReached as err:
        report["stopped"] = str(err)
    report["saved"]["ms"] = sum(s["ms"] for s in report["removable"])
    return {**report, **meter.totals()}


def compare_rates(before, after, level=0.05):
    """
    Did the pass rate really change? "better", "worse", "same", or "unclear" when a gap this size would come up by
    chance more often than `level` (one-sided Fisher exact test).
    """
    gap = after["passed"] * before["total"] - before["passed"] * after["total"]
    if gap == 0:
        return "same"
    low, high = (before, after) if gap > 0 else (after, before)
    passes = low["passed"] + high["passed"]
    ways = sum(math.comb(high["total"], k) * math.comb(low["total"], passes - k) for k in range(high["passed"], min(high["total"], passes) + 1))
    if ways / math.comb(low["total"] + high["total"], passes) > level:
        return "unclear"
    return "better" if gap > 0 else "worse"


def input_key(value):
    return dumps(to_plain(value)[0])


def uses_more(before, tokens):
    """Clearly more than before: a fifth more on average, and not because of one or two long runs."""
    return sum(tokens) / len(tokens) >= before * 1.2 and sum(t > before for t in tokens) >= len(tokens) * 0.75


def check(agent, *, passes, inputs=(None,), baseline=(), times=5, name="check", dir=None, freeze=(), recordings=None,
          max_cost=MAX_COST, max_reruns=MAX_RERUNS, on_run=None):
    """
    Did the agent get worse than `baseline`, a list of {"input", "passed", "total", "tokens"}? Everything runs for real,
    tools too, because any part may have changed. Only `freeze` tools do not run: they answer from `recordings`
    (input_key(input) -> run id), or with None.

    A few runs can go badly by luck, so an input that drops is run again, twice as many times, and judged on those
    runs alone. Only a drop too big to be luck fails without that.
    """
    folder, meter = str(dir or default_dir()), Meter(max_cost, max_reruns)
    saved = {input_key(r["input"]): r for r in baseline or ()}

    def sample(value, n):
        recording = (recordings or {}).get(input_key(value)) if freeze else None
        if recording:
            guard_frozen(must_load(folder, recording)["spans"], freeze)
        failed, runs = [], []
        while len(runs) < n:
            meter.start()
            run = trace(name, dir=folder, meta={"input": value, "check": True}, _freeze=freeze, _threads=True,
                        **({"replay": recording, "from_step": 0} if recording else {}))
            ok = False
            try:
                with run:
                    answer = call(agent, copy.deepcopy(value))
                ok = bool(call(passes, answer, value))
            except Exception:
                pass  # a crash is a failed run
            spans = must_load(folder, run.id)["spans"]
            meter.add(run.id, spans)
            guard_frozen(spans, freeze)
            if not ok and (error := api_error(spans)):
                raise LimitReached(f"a model call failed: {error}")
            runs.append((run.id, spans))
            if not ok:
                failed.append(run.id)
            if on_run:
                on_run(ok, run.id)
        return {"passed": n - len(failed), "total": n, "failed": failed, **_use(runs)}

    results, stopped = [], None
    try:
        for value in inputs:
            before = saved.get(input_key(value))
            now = sample(value, times)
            change = compare_rates(before, now) if before else "new"
            if before and now["passed"] / now["total"] < before["passed"] / before["total"] and compare_rates(before, now, 0.05 / len(inputs)) != "worse":
                now = sample(value, times * 2)
                change = compare_rates(before, now)
            result = {"input": to_plain(value)[0], **now, "change": change}
            if before:
                result["before"] = {k: before[k] for k in ("passed", "total", "tokens") if k in before}
                if before.get("tokens") and now.get("tokens") and uses_more(before["tokens"], now["tokens"]):
                    result["moreTokens"] = True
            results.append(result)
    except LimitReached as err:
        stopped = str(err)

    report = {"worse": any(r["change"] == "worse" for r in results), "inputs": results}
    # Small drops spread over many inputs can add up to a real one.
    if known := [r for r in results if "before" in r]:
        before, now = ({k: sum(r[k] for r in rates) for k in ("passed", "total")} for rates in ([r["before"] for r in known], known))
        report["overall"] = {"before": before, "now": now, "change": compare_rates(before, now)}
        report["worse"] |= report["overall"]["change"] == "worse"
    return {**report, **meter.totals(), **({"stopped": stopped} if stopped else {})}
