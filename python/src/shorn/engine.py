"""Recording the steps of a run, and giving them back without running them again."""
import copy
import functools
import hashlib
import inspect
import os
import secrets
import threading
import time
from contextvars import ContextVar
from typing import NamedTuple

from .plain import capped, dumps, to_plain
from .store import append_event, default_dir, load_run
from .usage import cost_of, norm_usage, own_prices

MAX_FIELD = 100_000  # bigger inputs and results (as JSON) are stored as a preview
wrapped = set()  # names given to tool() and step() so far


class Place(NamedTuple):
    """Where the code that runs now is: in which run, and inside which step."""
    run: "Run"
    parent: str | None
    kind: str | None


_here = ContextVar("shorn", default=None)
_shared = None  # where steps in threads that the agent started belong, while a test or a recording runs


def here():
    return _here.get() or _shared


def now():
    return int(time.time() * 1000)


def replayable(s, kind, name):
    """A recorded step can stand in for a real one only if it holds the complete result."""
    if not s or s.get("kind") != kind or s.get("name") != name or s.get("status") != "ok" or s.get("partial") or s.get("lossy"):
        return False
    return not any(isinstance(s.get(k), dict) and s[k].get("__truncated") for k in ("output", "chunks"))


def descendants(spans, root):
    ids, found = {root["id"]}, []
    for s in spans:
        if s.get("parent") in ids:
            ids.add(s["id"])
            found.append(s)
    return found


class Run:
    def __init__(self, name, folder, meta, replay, from_step, swap, models, freeze, memo, fresh, by_occurrence, edit):
        self.id = f"r-{_base36(now())}-{secrets.token_hex(2)}"
        self.name, self.dir, self.meta = name, folder, meta
        self.seq = 0
        self.replay = replay
        self.by_seq = {s["seq"]: s for s in replay["spans"]} if replay else {}
        self.from_step = from_step
        self.swap, self.models, self.freeze = swap or {}, models or {}, set(freeze)
        self.memo = memo
        self.fresh = fresh  # ask models again, even when the input is unchanged
        self.by_occurrence = by_occurrence  # changes are placed as "tool search #2" instead of by step number
        self.edit = edit  # changes every tool result on its way to the agent
        self.lock = threading.RLock()
        self.open, self.parents = set(), set()
        self.used = set()  # recorded steps that were given back
        self.with_steps = {s.get("parent") for s in replay["spans"]} if replay else set()
        self.counts, self.memo_seen, self.frozen = {}, {}, {}
        self.prices = own_prices()

    def write(self, event):
        append_event(self.dir, self.id, event)


def _base36(n):
    digits = ""
    while n:
        n, d = divmod(n, 36)
        digits = "0123456789abcdefghijklmnopqrstuvwxyz"[d] + digits
    return digits


def _count(counts, key):
    counts[key] = counts.get(key, 0) + 1
    return counts[key]


class Step:
    """
    One step being recorded. When `recorded` is set, that is its result and nothing must run.
    Otherwise run it, with `model` if that is set, and call done() or fail().
    """

    def __init__(self, kind, name, args, model=None, billing=None):
        place = here()
        self.run = run = place.run
        self.recorded = self.model = None
        plain, _ = to_plain(args)
        with run.lock:
            run.parents.add(place.parent)
            seq, run.seq = run.seq, run.seq + 1
            self.rec = {
                "t": "span", "id": f"s{seq}", "seq": seq, "parent": place.parent, "kind": kind, "name": name, "start": now(),
                "input": capped(plain, MAX_FIELD), "inputHash": hashlib.sha256(dumps(plain).encode()).hexdigest()[:16],
                **({"model": model} if model else {}), **({"billing": billing} if billing else {}),
            }
            self.memo_key = None
            self.recorded = self._find()
            if self.recorded is None:
                # Written up front, so a viewer can show the step while it runs.
                run.write({**self.rec, "t": "span_start"})

    def _find(self):
        run, rec = self.run, self.rec
        kind, name, seq = rec["kind"], rec["name"], rec["seq"]
        prior = self._after_retries(run.by_seq.get(seq))
        nth = _count(run.counts, (kind, name))
        at = f"{kind} {name} #{nth}" if run.by_occurrence else seq

        # Changed by a test. Only if it is still the same step: a changed result can send the agent down another path.
        other = run.swap.get(at)
        if other and other["kind"] == kind and other["name"] == name:
            if prior and prior["kind"] == kind and prior["name"] == name:
                run.seq += len(descendants(run.replay["spans"], prior))
            return self._serve(other, {"overridden": True})

        # Frozen: never runs, whatever its input.
        if name in run.freeze:
            nth = _count(run.frozen, name) - 1
            same = [s for s in run.replay["spans"] if s["kind"] == kind and s["name"] == name] if run.replay else []
            return self._serve(same[nth] if nth < len(same) else {"output": None}, {"replayed": True})

        other = run.models.get(at)
        if other and other["kind"] == kind and other["name"] == name:
            self.model = rec["model"] = other["model"]
            rec["remodeled"] = True
            return None

        # After a change, a recorded parent would hide it from everything inside.
        unsafe = run.swap and prior and any(s.get("parent") == prior["id"] for s in run.replay["spans"])
        asked_again = kind == "llm" and run.fresh
        if prior and not unsafe and not asked_again and (run.from_step is None or prior.get("endSeq", 0) <= run.from_step):
            if not replayable(prior, kind, name):
                rec["replayMiss"] = f"it returns a {prior['lossy']}, which a recording cannot give back" if prior.get("lossy") else "no complete recording"
            elif prior.get("inputHash") != rec["inputHash"]:
                rec["replayMiss"] = "input changed"
            else:
                run.used.add(prior["id"])
                return self._serve_all(prior)
            # Calls made at the same time can come in another order.
            moved = next((s for s in run.replay["spans"] if s["id"] not in run.used and s.get("inputHash") == rec["inputHash"] and replayable(s, kind, name)
                          and (run.from_step is None or s.get("endSeq", 0) <= run.from_step) and s["id"] not in run.with_steps), None)
            if moved:
                run.used.add(moved["id"])
                del rec["replayMiss"]
                return self._serve(moved, {"replayed": True})

        # An earlier rerun already made this exact call, so do not pay for it again.
        if run.memo is not None:
            call = (kind, name, rec["inputHash"])
            self.memo_key = (*call, _count(run.memo_seen, call) - 1)
            hit = run.memo.get(self.memo_key)
            if hit:
                return self._serve(hit, {"replayed": True})
        return None

    def _after_retries(self, prior):
        """A model call that failed and was sent again unchanged counts as one step: the try that worked."""
        if not prior or prior["kind"] != "llm" or prior.get("status") != "error":
            return prior
        at = prior["seq"] + 1
        while True:
            s = self.run.by_seq.get(at)
            if not s or any(s.get(k) != prior.get(k) for k in ("kind", "name", "parent", "inputHash")):
                return prior
            if s.get("status") != "error":
                self.run.seq = at + 1  # skip the failed tries, so later steps still line up
                return s
            at += 1

    def _serve(self, source, flags):
        rec, usage = self.rec, source.get("usage") or source.get("cachedUsage")
        self.run.write({
            **rec, **{k: source[k] for k in ("model", "output", "stream", "chunks") if k in source},
            "status": "ok", "end": rec["start"], "endSeq": self.run.seq, **flags, **({"cachedUsage": usage} if usage else {}),
        })
        return source

    def _serve_all(self, prior):
        """Copy a recorded step, and the steps inside it, into this run."""
        run, t = self.run, now()
        inside = descendants(run.replay["spans"], prior)
        seqs = {prior["id"]: self.rec["seq"], **{s["id"]: run.seq + i for i, s in enumerate(inside)}}
        run.seq += len(inside)
        for s in [prior, *inside]:
            usage = s.get("usage") or s.get("cachedUsage")
            run.write({
                **{k: v for k, v in s.items() if k not in ("usage", "cost", "cachedUsage", "replayMiss")},
                "id": f"s{seqs[s['id']]}", "seq": seqs[s["id"]], "parent": self.rec["parent"] if s is prior else f"s{seqs[s['parent']]}",
                "start": t, "end": t, "endSeq": run.seq, "replayed": True, **({"cachedUsage": usage} if usage else {}),
            })
        return prior

    def output(self):
        return copy.deepcopy(self.recorded.get("output"))

    def give(self, result):
        return self.run.edit(result) if self.run.edit and self.rec["kind"] == "tool" else result

    def inside(self):
        return _here.set(Place(self.run, self.rec["id"], self.rec["kind"]))

    def done(self, result, usage=None, **more):
        plain, lossy = to_plain(result)
        self._finish("ok", output=capped(plain, MAX_FIELD), **({"lossy": lossy} if lossy else {}), **more, usage=norm_usage(usage))

    def fail(self, err):
        self._finish("error", error=to_plain(err)[0])

    def _finish(self, status, usage=None, **more):
        run, rec = self.run, self.rec
        with run.lock:
            rec.update(status=status, end=now(), endSeq=run.seq, **more)
            if rec["kind"] == "llm":
                rec.update(usage=usage, cost=cost_of(run.prices, rec.get("model"), usage))
            # Only steps with nothing inside: a parent stands for everything that ran in it.
            if self.memo_key and rec["id"] not in run.parents and replayable(rec, rec["kind"], rec["name"]):
                run.memo[self.memo_key] = dict(rec)
            run.write({k: v for k, v in rec.items() if k != "input"})  # the input is already on disk


class trace:
    """
    Record everything inside as one run:
        with trace("support") as run: ...
    With replay=<run id> steps answer from that run while their input is the same; from_step=3 runs step 3 and later for real.
    """

    def __init__(self, name, *, dir=None, meta=None, replay=None, from_step=None,
                 _swap=None, _models=None, _freeze=(), _memo=None, _fresh=False, _by_occurrence=False, _threads=False, _edit=None):
        folder = str(dir or default_dir())
        base = load_run(folder, replay) if isinstance(replay, str) else replay
        if replay and not base:
            raise ValueError(f"cannot replay unknown run {replay!r}")
        self._run = Run(name, folder, meta or {}, base, from_step, _swap, _models, _freeze, _memo, _fresh, _by_occurrence, _edit)
        self._replay, self._threads = base, _threads
        self.id = self._run.id

    def __enter__(self):
        global _shared
        run = self._run
        run.write({
            "t": "run", "id": run.id, "name": run.name, "start": now(), "pid": os.getpid(), "meta": to_plain(run.meta)[0],
            **({"replayOf": self._replay["id"], "from": run.from_step} if self._replay else {}),
        })
        place = Place(run, None, None)
        self._token = _here.set(place)
        if self._threads:
            _shared = place
        return self

    def __exit__(self, _type, err, _tb):
        global _shared
        _here.reset(self._token)
        if self._threads:
            _shared = None
        for stop in list(self._run.open):  # streams nobody finished reading
            stop()
        self._run.write({"t": "run_end", "end": now(), "status": "error" if err else "ok", **({"error": to_plain(err)[0]} if err else {})})
        return False


def _recorder(kind, name, fn):
    if fn is None and callable(name):
        return _recorder(kind, name.__name__, name)
    if fn is None:
        return lambda f: _recorder(kind, name, f)
    wrapped.add(name)

    def start(args, kwargs):
        return Step(kind, name, [*args, kwargs] if kwargs else list(args))

    if inspect.iscoroutinefunction(fn) or inspect.iscoroutinefunction(getattr(fn, "__call__", None)):
        @functools.wraps(fn)
        async def run(*args, **kwargs):
            if not here():
                return await fn(*args, **kwargs)
            s = start(args, kwargs)
            if s.recorded is not None:
                return s.give(s.output())
            token = s.inside()
            try:
                result = await fn(*args, **kwargs)
            except BaseException as err:
                s.fail(err)
                raise
            finally:
                _here.reset(token)
            s.done(result)
            return s.give(result)
    else:
        @functools.wraps(fn)
        def run(*args, **kwargs):
            if not here():
                return fn(*args, **kwargs)
            s = start(args, kwargs)
            if s.recorded is not None:
                return s.give(s.output())
            token = s.inside()
            try:
                result = fn(*args, **kwargs)
            except BaseException as err:
                s.fail(err)
                raise
            finally:
                _here.reset(token)
            s.done(result)
            return s.give(result)
    return run


def tool(name, fn=None):
    """Record a tool. Use it as @tool, as @tool("name"), or as tool("name", function). Outside a run it changes nothing."""
    return _recorder("tool", name, fn)


def llm(name, fn=None):
    """Record a model call that wrap() cannot see, when the function returns plain data. Used like tool()."""
    return _recorder("llm", name, fn)


def step(name, fn=None):
    """Record a part of your agent as one step, with everything inside it. Used like tool()."""
    return _recorder("step", name, fn)
