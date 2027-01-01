"""The tracewright command."""
import argparse
import importlib.util
import json
import re
import sys
import time
from pathlib import Path

from . import __version__
from .engine import trace
from .experiments import MAX_COST, call, compare_rates, flaky, prune
from .store import default_dir, must_load, own_runs, spent_by
from .usage import total_tokens
from .watch import unwrapped

CHANGES = {"better": "better", "worse": "worse", "same": "no change", "unclear": "could be luck, use a higher --times to be sure"}


def clean(v):
    """Trace text is untrusted: keep control characters out of the terminal."""
    return re.sub(r"[\x00-\x1f\x7f-\x9f]+", " ", v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, default=str))


def usd(c):
    return "<$0.0001" if 0 < c < 0.0001 else f"${c:.4f}" if c < 0.01 else f"${c:.2f}"


def ms(n):
    return f"{n:.0f}ms" if n < 1000 else f"{n / 1000:.2f}s"


def label(v):
    return "" if v is None else clean(v)


class Check:
    """A check file: a Python file with agent(input) and passes(answer, input); inputs, freeze, models and name are optional."""

    def __init__(self, file):
        path = Path(file).resolve()
        if not path.is_file():
            raise ValueError(f"no such file: {file}")
        sys.path.insert(0, str(path.parent))
        spec = importlib.util.spec_from_file_location(path.stem, path)
        if not spec:
            raise ValueError(f"{file} is not a Python file")
        module = importlib.util.module_from_spec(spec)
        sys.modules.setdefault(path.stem, module)
        spec.loader.exec_module(module)
        self.agent, self.passes = getattr(module, "agent", None), getattr(module, "passes", None)
        if not callable(self.agent) or not callable(self.passes):
            raise ValueError(f"{file} must have agent(input) and passes(answer, input)")
        self.file = file
        self.inputs = list(getattr(module, "inputs", [None]))
        self.freeze, self.models = list(getattr(module, "freeze", [])), list(getattr(module, "models", []))
        self.name = getattr(module, "name", path.stem)


def record_one(folder, check, value, say):
    run = trace(check.name, dir=folder, meta={"input": value}, _threads=True)
    with run:
        answer = call(check.agent, value)
    say(f"{run.id}  {'pass' if call(check.passes, answer, value) else 'FAIL'}  {label(value)}")
    recorded = must_load(folder, run.id)
    if not any(s["kind"] == "llm" for s in recorded["spans"]):
        say("  no model call was recorded. Is your client inside wrap()?")
    if loose := unwrapped(recorded["spans"]):
        say(f"  {loose_line(loose)}")
    return recorded


def runs_for(folder, check, args):
    """The runs to work on, and what may still be spent on them. Records each input once if nothing is recorded yet."""
    if args.run:
        return args.run, args.max_cost
    latest = {}
    for r in own_runs(folder):
        if r["name"] == check.name and r["status"] == "ok":
            latest.setdefault(json.dumps(r["meta"].get("input")), r["id"])
    if latest:
        return list(latest.values()), args.max_cost
    # Recording runs every tool for real, so never do that unasked when some of them must not run.
    if check.freeze:
        raise ValueError(f"no recorded runs for \"{check.name}\". Recording runs its frozen tools ({', '.join(check.freeze)}) for real, so do that yourself:  tracewright record {check.file}")

    def say(line):
        print(line, file=sys.stderr if args.json else sys.stdout)
    say(f"no recorded runs for \"{check.name}\" yet, recording each input once")
    runs, spent = [], 0
    for value in check.inputs:
        if spent >= args.max_cost:
            raise ValueError(f"stopped at the ${args.max_cost:g} spending limit while recording")
        run = record_one(folder, check, value, lambda line: say(f"  {line}"))
        spent += spent_by(run)[1] or 0
        runs.append(run["id"])
    say(f"recording cost {usd(spent)}\n" if spent else "")
    return runs, max(0, args.max_cost - spent)


def spent_line(report):
    parts = [f"{report['reruns']} reruns"]
    if report["spent"] or not report["unpriced"]:
        parts.append(f"{usd(report['spent'])} of model calls")
    if n := report["unpriced"]:
        parts.append(f"{n} model call{'s' if n > 1 else ''} with no known price")
    return ", ".join(parts)


def loose_line(names):
    return f"used without tool(), so tests probably run {'them' if len(names) > 1 else 'it'} for real: {clean(', '.join(names))}"


def differing(a, b):
    """Two values on one line each, cut to the part where they start to differ."""
    x, y = (clean(json.dumps(v, ensure_ascii=False)) for v in (a, b))
    at = next((i for i, (p, q) in enumerate(zip(x, y)) if p != q), min(len(x), len(y)))
    start = max(0, at - 30)
    return [f"{'...' if start else ''}{v[start:start + 100]}{'...' if len(v) > start + 100 else ''}" for v in (x, y)]


def print_real(report):
    """Tools that did not answer from the recording. Someone may not have meant them to run."""
    real = report.get("realTools", [])
    if real:
        print("\nthese tools ran for real, not from the recording:")
    for t in real:
        print(f"  {clean(t['name'])}  {t['calls']} time{'s' if t['calls'] > 1 else ''} in {t['runs']} run{'s' if t['runs'] > 1 else ''}: {t['reason']}")
        if t["reason"] == "called with something new":
            was, now = differing(t["recorded"], t["input"])
            print(f"    recorded  {was}\n    now       {now}")
        print(f"    see one:  tracewright show {t['example']}")
    if real:
        print("If one of them sends, saves or changes something, list it in freeze.")
    if report.get("unwrapped"):
        print(f"\n{loose_line(report['unwrapped'])}")


def run_record(args, folder):
    check = Check(args.file)
    for value in args.input or check.inputs:
        record_one(folder, check, value, print)


def run_flaky(args, folder):
    check = Check(args.file)
    runs, max_cost = runs_for(folder, check, args)
    report = flaky(check.agent, runs=runs, passes=check.passes, dir=folder, times=args.times, freeze=check.freeze, max_cost=max_cost,
                   on_run=None if args.json else lambda ok, run: print(f"  {'pass' if ok else 'FAIL'}  {run}", flush=True))
    history_file = Path(folder) / "flaky.json"
    try:
        history = json.loads(history_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        history = {}  # a damaged history only costs the comparison
    for r in report["inputs"]:
        now = {"passed": len(r["passed"]), "total": len(r["passed"]) + len(r["failed"])}
        if now["total"] < args.times:
            continue  # stopped early: not a fair result to compare or keep
        key = json.dumps([check.name, r["input"]], separators=(",", ":"), ensure_ascii=False)
        if before := history.get(key):
            r["before"] = {**before, "change": compare_rates(before, now)}
        history[key] = {**now, "at": int(time.time() * 1000)}
    history_file.write_text(json.dumps(history, indent=2) + "\n", encoding="utf-8")
    if args.json:
        return print(json.dumps(report, indent=2))
    print()
    for r in report["inputs"]:
        total = len(r["passed"]) + len(r["failed"])
        print(f"{len(r['passed'])} of {total} passed  {label(r['input'])}")
        if before := r.get("before"):
            print(f"  last time {before['passed']} of {before['total']}: {CHANGES[before['change']]}")
        if r.get("tokens"):
            print(f"  {sum(r['tokens']) / len(r['tokens']):.0f} tok per run")
        if repeats := r.get("repeats"):
            print(f"  {repeats['runs']} of {total} runs repeated a tool call and got the same result: {clean(', '.join(repeats['tools']))}")
            print(f"    see one:  tracewright show {repeats['example']}")
        if r["failed"]:
            print(f"  see a failure:  tracewright show {r['failed'][0]}")
    print(f"\n{spent_line(report)}")
    if report.get("stopped"):
        print(report["stopped"])
    print_real(report)


def describe(s):
    if s["verdict"] == "final check":
        return f"{s['runs']} fresh runs with all cuts"
    nth = "" if s["key"].endswith("#1") else f" {s['key'][s['key'].rindex('#'):]}"
    name = clean(f"{s['kind']} {s['name']}{nth}")
    return name + {
        "trimming": ": finding how much of its result is used",
        "too big": f": {max(1, round(s.get('used', 0) * 100))}% of its result was enough",
        "cheaper ok": f": {s.get('to')} instead of {s.get('from')}",
        "needs more": f": {s.get('to')} is not enough",
        "error": f": {s.get('to') or 'a model call'} failed: {clean(s.get('error') or 'unknown error')[:100]}",
    }.get(s["verdict"], ": same call and result as earlier in the run, so tell the model not to repeat it" if s.get("repeated")
          else ": without it the agent takes extra steps" if s.get("extraSteps") else "")


def run_prune(args, folder):
    check = Check(args.file)
    runs, max_cost = runs_for(folder, check, args)

    def say(s):
        if args.json:
            return
        print(f"  {'repeated' if s.get('repeated') else s['verdict']:<11}  {describe(s)}", flush=True)
        if s["verdict"] == "too big":
            for e in s["enough"][:3]:
                print(f"               {label(e['input'])[:60]}  -> {clean(e['output'])[:160]}")
    if not args.json:
        print(f"testing {check.name} on {len(runs)} input{'s' if len(runs) > 1 else ''}\n")
    report = prune(check.agent, runs=runs, passes=check.passes, dir=folder, tries=args.tries, freeze=check.freeze, trim=not args.no_trim,
                   models=args.models.split(",") if args.models else check.models, confirm=args.confirm, max_cost=max_cost, on_step=say)
    if args.json:
        return print(json.dumps(report, indent=2))
    if report.get("reason"):
        print(report["reason"])
        return print_real(report)
    before, saved = report["before"], report["saved"]

    def line(what, items, name, extra=None):
        if not items:
            return
        amount = saved.get(name, {"tokens": 0, "cost": 0})
        parts = [extra] if extra else []
        if amount["tokens"] >= 1:
            parts.append(f"{amount['tokens']:.0f} tok")
        if amount["cost"] > 0:
            parts.append(f"{usd(amount['cost'])} ({amount['cost'] / before['cost'] * 100:.0f}%)")
        print(f"  {what:<28}  {', '.join(parts) or 'no measurable saving'}")
    print(f"\nsaves per run{', of ' + usd(before['cost']) if before['cost'] else ''}:")
    removable, trimmed, cheaper = report["removable"], report["trimmed"], report["cheaper"]
    line(f"drop {len(removable)} unneeded", removable, "drop", ms(saved["ms"]) if saved["ms"] >= 1 else None)
    line(f"trim {len(trimmed)} big result{'s' if len(trimmed) > 1 else ''}, up to", trimmed, "trim")
    line(f"cheaper model for {len(cheaper)}", cheaper, "models")
    if not (removable or trimmed or cheaper):
        print("  nothing to cut")
    print()
    if c := report.get("confirmed"):
        print(f"final check: with all cuts, {c['passed']} of {c['runs']} fresh runs passed")
        if c["applied"] < c["runs"]:
            print(f"only {c['applied']} of {c['runs']} reached every cut: the agent takes a different path each time, so trust this less")
        if "original" in c:
            print(f"the original agent passed {c['original']} of {c['runs']}: " + (
                "these cuts make it less reliable" if c["original"] > c["passed"] else "it is no more reliable than the cut one"))
    print(spent_line(report))
    print_real(report)
    if report.get("stopped"):
        print(report["stopped"])


def run_show(args, folder):
    if args.id:
        run = must_load(folder, args.id)
    else:
        run = next(iter(own_runs(folder)), None)
        if not run:
            raise ValueError(f"no runs in {folder}")
    if args.step is not None:
        s = next((s for s in run["spans"] if s["seq"] == args.step), None)
        if not s:
            raise ValueError(f"no step {args.step} in {run['id']}")
        print(f"step {s['seq']}  {s['kind']} {clean(s['name'])}  {s['status']}  {clean(s.get('model') or '')}".rstrip())
        for key in ("input", "output", "error"):
            if key in s:
                print(f"\n{key}:\n" + re.sub(r"[\x7f-\x9f]", " ", json.dumps(s[key], indent=2, ensure_ascii=False)))
        return
    tokens, cost = spent_by(run)
    print(f"{clean(run['name'])}  {run['id']}  {run['status']}\n{tokens} tok  {usd(cost) if cost is not None else '-'}\n")
    depth, rows = {}, []
    for s in run["spans"]:
        depth[s["id"]] = d = depth.get(s.get("parent"), -1) + 1
        notes = [
            s["status"] if s["status"] != "ok" else "", "cached" if s.get("replayed") else "", "changed" if s.get("overridden") else "",
            "partly read" if s.get("partial") else "", f"ran for real: {s['replayMiss']}" if s.get("replayMiss") else "",
            clean((s.get("error") or {}).get("message") or "")[:60],
        ]
        rows.append([
            str(s["seq"]), f"{'  ' * d}{s['kind']} {clean(s['name'])}", ms(s["end"] - s["start"]) if s.get("end") and not s.get("replayed") else "-",
            f"{total_tokens(s['usage'])} tok" if s.get("usage") else "", ", ".join(n for n in notes if n),
        ])
    widths = [max((len(r[i]) for r in rows), default=0) for i in range(4)]
    for r in rows:
        print("  ".join([r[0].rjust(widths[0]), r[1].ljust(widths[1]), r[2].rjust(widths[2]), r[3].rjust(widths[3]), r[4]]).rstrip())


def whole(least):
    def number(text):
        n = int(text)
        if n < least:
            raise ValueError
        return n
    number.__name__ = "whole number"
    return number


def dollars(text):
    n = float(text)
    if not 0 <= n < float("inf"):
        raise ValueError
    return n


def main(argv=None):
    parser = argparse.ArgumentParser(prog="tracewright", description="Find out which steps your LLM agent does not need, by rerunning it.")
    parser.add_argument("--version", action="version", version=__version__)
    commands = parser.add_subparsers(dest="command", required=True, metavar="command")

    def command(name, run, text):
        p = commands.add_parser(name, help=text, description=text)
        p.set_defaults(go=run)
        p.add_argument("--dir", help="where runs are kept (default: ./.tracewright, or TRACEWRIGHT_DIR)")
        return p

    def experiment(name, run, text):
        p = command(name, run, text)
        p.add_argument("file", help="your check file")
        p.add_argument("--run", action="append", metavar="ID", help="only this recorded run (can be repeated)")
        p.add_argument("--max-cost", type=dollars, default=MAX_COST, metavar="USD", help="stop spending here (default 1)")
        p.add_argument("--json", action="store_true", help="print the full report")
        return p

    p = command("record", run_record, "run your agent once per input")
    p.add_argument("file", help="your check file")
    p.add_argument("input", nargs="*", help="instead of the inputs in the file")
    p = experiment("prune", run_prune, "what can your agent do without?")
    p.add_argument("--models", metavar="A,B", help="also try these cheaper models")
    p.add_argument("--tries", type=whole(1), default=1, metavar="N", help="passes required in a row (default 1)")
    p.add_argument("--confirm", type=whole(0), default=3, metavar="N", help="fresh runs per input at the end, to check the cuts together (default 3)")
    p.add_argument("--no-trim", action="store_true", help="skip trimming big results")
    p = experiment("flaky", run_flaky, "how often does it pass?")
    p.add_argument("--times", type=whole(1), default=5, metavar="N", help="runs per input (default 5)")
    p = command("show", run_show, "the steps of a run")
    p.add_argument("id", nargs="?", help="default: the latest recording")
    p.add_argument("--step", type=whole(0), metavar="N", help="what went into this step, and what came out")

    args = parser.parse_args(argv)
    try:
        args.go(args, str(Path(args.dir or default_dir()).resolve()))
    except KeyboardInterrupt:
        sys.exit(130)
    except ValueError as err:
        sys.exit(f"tracewright: {err}")
