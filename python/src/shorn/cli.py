"""The shorn command."""
import argparse
import importlib.util
import json
import os
import re
import sys
import time
import traceback
from pathlib import Path

from . import __version__
from .engine import trace
from .experiments import MAX_COST, call, check, compare_rates, flaky, input_key, prune
from .sources import facts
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
        call(spec.loader.exec_module, module)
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


def recordings_of(folder, check):
    """The latest good recording of each input: input_key(input) -> run id."""
    latest = {}
    for r in own_runs(folder):
        if r["name"] == check.name and r["status"] == "ok":
            latest.setdefault(input_key(r["meta"].get("input")), r["id"])
    return latest


def runs_for(folder, check, args):
    """The runs to work on, and what may still be spent on them. Records each input once if nothing is recorded yet."""
    if args.run:
        return args.run, args.max_cost
    if latest := recordings_of(folder, check):
        return list(latest.values()), args.max_cost
    # Recording runs every tool for real, so never do that unasked when some of them must not run.
    if check.freeze:
        raise ValueError(f"no recorded runs for \"{check.name}\". Recording runs its frozen tools ({', '.join(check.freeze)}) for real, so do that yourself:  shorn record {check.file}")

    if not check.inputs:
        raise ValueError(f"inputs is empty in {check.file}")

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
        print(f"    see one:  shorn show {t['example']}")
    if real:
        print("If one of them sends, saves or changes something, list it in freeze.")
    if report.get("unwrapped"):
        print(f"\n{loose_line(report['unwrapped'])}")


def run_record(args, folder):
    check = Check(args.file)
    for value in args.input or check.inputs:
        record_one(folder, check, value, print)


def print_use(r, total, indent):
    if tokens := r.get("tokens"):
        now, before = sum(tokens) / len(tokens), (r.get("before") or {}).get("tokens")
        print(f"{indent}{now:.0f} tok per run{f', was {before}' if before else ''}{f': {(now / before - 1) * 100:.0f}% MORE' if r.get('moreTokens') else ''}")
    if repeats := r.get("repeats"):
        print(f"{indent}{repeats['runs']} of {total} runs repeated a tool call and got the same result: {clean(', '.join(repeats['tools']))}")
        print(f"{indent}  see one:  shorn show {repeats['example']}")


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
        print_use(r, total, "  ")
        if r["failed"]:
            print(f"  see a failure:  shorn show {r['failed'][0]}")
    print(f"\n{spent_line(report)}")
    if report.get("stopped"):
        print(report["stopped"])
    print_real(report)


# On Qwen3 4B this worked in 19 of 20 runs.
TRUST = "What the tools return is newer than what you know. If they disagree, the tools are right: answer with what they say, and do not correct it."


def run_facts(args, folder):
    mod = Check(args.file)
    runs, max_cost = runs_for(folder, mod, args)
    report = facts(mod.agent, runs=runs, passes=mod.passes, dir=folder, times=args.times, freeze=mod.freeze, max_cost=max_cost,
                   on_run=None if args.json else lambda verdict, run: print(f"  {verdict:<7}  {run}", flush=True))
    if args.json:
        return print(json.dumps(report, indent=2))
    print()
    ignored = False
    for r in report["inputs"]:
        if r["input"] is not None:
            print(label(r["input"]))
        if "reason" in r:
            print(f"  {r['reason']}\n")
        if "answer" not in r:
            continue
        print(f"  answer: {clean(r['answer'])[:160]}")
        for f in r["facts"]:
            total = f["follows"] + f["ignores"] + f["unclear"]
            if not total:
                continue  # stopped before its first run
            ignored |= f["ignores"] > 0
            print(f"  {'IGNORED' if f['ignores'] else 'used' if f['follows'] else 'unclear':<8}  {clean(f['value'])} from {clean(', '.join(f['tools']))}, changed to {clean(f['changedTo'])}: " + (
                f"the answer still said {clean(f['value'])} in {f['ignores']} of {total} runs" if f["ignores"]
                else f"the answer followed in {f['follows']} of {total} runs" if f["follows"] else "no run gave a clear answer"))
            if "example" in f:
                print(f"            see one:  shorn show {f['example']}")
            if f["accepted"]:
                print(f"  WEAK TEST  passes() also accepts {clean(f['changedTo'])}, so it would not notice a wrong {f['kind']}")
        if r["unsourced"]:
            print(f"  no source  {clean(', '.join(r['unsourced']))}: in no tool result, so worked out or made up")
        if not r["facts"] and not r["unsourced"]:
            print("  no number, name or date in this answer came from a tool, so there is nothing to change")
        print()
    if ignored:
        print(f"IGNORED means it came from somewhere else: the model's memory, or your prompt.\nThis often helps, at the end of the prompt:\n  {TRUST}\n")
    print(spent_line(report))
    if report.get("stopped"):
        print(f"{report['stopped']}, so not everything was tested")
    print_real(report)


def read_baseline(file):
    """Results saved earlier, or None if there is no such file."""
    if not file.exists():
        return None

    def valid(r):
        return 0 <= r["passed"] <= r["total"] and r["total"] > 0 and r.get("tokens", 1) > 0 and "input" in r
    try:
        rates = json.loads(file.read_text(encoding="utf-8"))["inputs"]
        if all(valid(r) for r in rates):
            return rates
    except (ValueError, KeyError, TypeError):
        pass
    # Carrying on without a baseline would let a worse agent through.
    raise ValueError(f"{file} is damaged: restore it, or delete it and run check again")


def run_check(args, folder):
    """Exit codes: 0 fine, 1 the agent got worse, 2 could not tell."""
    mod = Check(args.file)
    if not mod.inputs:
        raise ValueError(f"inputs is empty in {args.file}, so there is nothing to check")
    file = Path(args.file).resolve().with_suffix(".baseline.json")
    shown = file.relative_to(Path.cwd()) if file.is_relative_to(Path.cwd()) else file
    baseline = None if args.save else read_baseline(file)
    known = {input_key(r["input"]) for r in baseline or ()}
    # A build that quietly made its own baseline would always pass.
    if os.environ.get("CI") and not args.save and any(input_key(i) not in known for i in mod.inputs):
        raise ValueError(f"{f'no baseline at {shown}' if baseline is None else f'{shown} is missing some inputs'}: run  shorn check {args.file}  on your machine and commit that file")
    recordings = recordings_of(folder, mod)
    if mod.freeze and any(input_key(i) not in recordings for i in mod.inputs):
        print(f"note: no recording for some inputs, so there frozen tools ({', '.join(mod.freeze)}) return None", file=sys.stderr)
    report = check(mod.agent, passes=mod.passes, inputs=mod.inputs, baseline=baseline, times=args.times, name=mod.name, dir=folder, freeze=mod.freeze,
                   recordings=recordings, max_cost=args.max_cost, on_run=None if args.json else lambda ok, run: print(f"  {'pass' if ok else 'FAIL'}  {run}", flush=True))
    fresh, stopped = [r for r in report["inputs"] if r["change"] == "new"], report.get("stopped")
    save = fresh and not stopped
    if save:
        rates = [{k: r[k] for k in ("input", "passed", "total")} | ({"tokens": round(sum(r["tokens"]) / len(r["tokens"]))} if r.get("tokens") else {}) for r in fresh]
        file.write_text(json.dumps({"inputs": [*(baseline or []), *rates]}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    code = 1 if report["worse"] else 2 if stopped else 0
    if args.json:
        print(json.dumps(report, indent=2))
        return code
    print()
    for r in report["inputs"]:
        before, change = r.get("before"), r["change"]
        was = f", was {before['passed']} of {before['total']}" if before else ""
        print(f"{'WORSE' if change == 'worse' else 'new  ' if change == 'new' else 'ok   '}  {r['passed']} of {r['total']} passed{was}  {label(r['input'])}".rstrip())
        if change == "unclear" and r["passed"] / r["total"] < before["passed"] / before["total"]:
            print("       lower, but could be luck")
        if change == "new" and not r["passed"]:
            print("       never passes, so check cannot notice it getting worse")
        print_use(r, r["total"], "       ")
        if r["failed"]:
            print(f"       see a failure:  shorn show {r['failed'][0]}")
    overall = report.get("overall") or {}
    if overall.get("change") == "worse" and not any(r["change"] == "worse" for r in report["inputs"]):
        now, before = overall["now"], overall["before"]
        print(f"WORSE  {now['passed']} of {now['total']} passed over all inputs, was {before['passed']} of {before['total']}")
    print(f"\n{spent_line(report)}")
    if stopped:
        print(f"{stopped}, so not every input was checked")
    if save:
        print(f"saved to {shown}: commit it, later checks compare with it")
    if report["worse"]:
        print("the agent got worse. If you meant that, accept it with --save")
    elif not save and not stopped:
        print("not worse" + (", in fact better: --save makes this the new baseline" if overall.get("change") == "better" else "")
              + (", but it uses more tokens" if any(r.get("moreTokens") for r in report["inputs"]) else ""))
    return code


def run_audit(args, folder):
    mod = Check(args.file)
    runs, max_cost = runs_for(folder, mod, args)
    total, real, loose = {"reruns": 0, "spent": 0, "unpriced": 0}, {}, []

    def part(what, experiment, **options):
        if not args.json:
            print(what, flush=True)
        report = experiment(mod.agent, runs=runs, passes=mod.passes, dir=folder, freeze=mod.freeze, max_cost=max(0, max_cost - total["spent"]), **options)
        for k in total:
            total[k] += report[k]
        for t in report.get("realTools", []):
            before = real.get(t["name"])
            real[t["name"]] = {**before, "calls": before["calls"] + t["calls"], "runs": before["runs"] + t["runs"]} if before else t
        loose.extend(n for n in report.get("unwrapped", []) if n not in loose)
        return report

    reliable = part(f"1/3  running each input {args.times} times", flaky, times=args.times)
    passed, failed = ([run for r in reliable["inputs"] for run in r[k]] for k in ("passed", "failed"))
    # Without a good answer there is nothing for the other two to compare with.
    go = passed and not reliable.get("stopped")
    used = part("2/3  changing what the tools return, to see if the answers follow", facts, times=args.times) if go else None
    smaller = part("3/3  trying without each step, and with shorter results", prune, models=mod.models) if go and not used.get("stopped") else None
    if args.json:
        return print(json.dumps({"flaky": reliable, "facts": used, "prune": smaller, **total}, indent=2))

    todo, count = [], len(passed) + len(failed)
    print(f"\nreliable    {len(passed)} of {count} runs passed")
    if failed:
        todo.append((f"it fails {len(failed)} of {count} times. Look at one:" if passed else f"it did not pass once in {count} runs. Look at one:", f"shorn show {failed[0]}"))
    if repeats := next((r["repeats"] for r in reliable["inputs"] if "repeats" in r), None):
        todo.append((f"it repeats a tool call and gets the same result ({clean(', '.join(repeats['tools']))}). See one:", f"shorn show {repeats['example']}"))
    if used:
        values = [f for r in used["inputs"] for f in r["facts"] if f["follows"] + f["ignores"] + f["unclear"]]
        ignored, weak = ([clean(f["value"]) for f in values if f[k]] for k in ("ignores", "accepted"))
        print("uses tools  " + (f"{sum(f['follows'] > 0 and not f['ignores'] for f in values)} of {len(values)} values in the answers followed the tools" if values
                                else "not tested: no number, name or date in the answers came from a tool"))
        if ignored:
            todo.append((f"it does not always use its tools for {', '.join(ignored)}. See an instruction that often helps:", f"shorn facts {args.file}"))
        if weak:
            todo.append((f"passes() also accepts wrong values for {', '.join(weak)}. Make it stricter in {args.file}", None))
    if smaller:
        found = [(smaller["removable"], "cut", "step"), (smaller["trimmed"], "shorten", "result"), (smaller["cheaper"], "use a cheaper model for", "call")]
        cuts = [f"{verb} {len(items)} {noun}{'s' if len(items) > 1 else ''}" for items, verb, noun in found if items]
        confirmed = smaller.get("confirmed")
        if cuts and confirmed and confirmed["passed"] == confirmed["runs"]:
            print(f"can go      {len(smaller['removable'])} of {len(smaller['removable']) + len(smaller['needed'])} steps, and it still passed {confirmed['passed']} of {confirmed['runs']} fresh runs")
            todo.append((f"{' and '.join(cuts)}. See which:", f"shorn prune {args.file}"))
        elif not smaller.get("stopped"):
            print("can go      " + (smaller.get("reason") or ("nothing for sure: it passed less often with all cuts" if cuts else "nothing")))
    stopped = next((r["stopped"] for r in (reliable, used, smaller) if r and "stopped" in r), None)
    print("\nwhat to do:" if todo else "" if stopped or real or loose else "\nnothing to fix")
    for i, (what, then) in enumerate(todo, 1):
        print(f"  {i}. {what}" + (f"\n       {then}" if then else ""))
    print(f"\n{spent_line(total)}")
    if stopped:
        print(f"{stopped}, so not everything was checked")
    print_real({"realTools": list(real.values()), "unwrapped": loose})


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
    parser = argparse.ArgumentParser(prog="shorn", description="Find out which steps your LLM agent does not need, by rerunning it.")
    parser.add_argument("--version", action="version", version=__version__)
    commands = parser.add_subparsers(dest="command", required=True, metavar="command")

    def command(name, run, text):
        p = commands.add_parser(name, help=text, description=text)
        p.set_defaults(go=run)
        p.add_argument("--dir", help="where runs are kept (default: ./.shorn, or SHORN_DIR)")
        return p

    def experiment(name, run, text, recorded=True):
        p = command(name, run, text)
        p.add_argument("file", help="your check file")
        if recorded:
            p.add_argument("--run", action="append", metavar="ID", help="only this recorded run (can be repeated)")
        p.add_argument("--max-cost", type=dollars, default=MAX_COST, metavar="USD", help="stop spending here (default 1)")
        p.add_argument("--json", action="store_true", help="print the full report")
        return p

    p = command("record", run_record, "run your agent once per input")
    p.add_argument("file", help="your check file")
    p.add_argument("input", nargs="*", help="instead of the inputs in the file")
    p = experiment("audit", run_audit, "start here: runs flaky, facts and prune, says what to do")
    p.add_argument("--times", type=whole(1), default=3, metavar="N", help="runs per input, and per value (default 3)")
    p = experiment("prune", run_prune, "what can your agent do without?")
    p.add_argument("--models", metavar="A,B", help="also try these cheaper models")
    p.add_argument("--tries", type=whole(1), default=1, metavar="N", help="passes required in a row (default 1)")
    p.add_argument("--confirm", type=whole(0), default=3, metavar="N", help="fresh runs per input at the end, to check the cuts together (default 3)")
    p.add_argument("--no-trim", action="store_true", help="skip trimming big results")
    p = experiment("flaky", run_flaky, "how often does it pass?")
    p.add_argument("--times", type=whole(1), default=5, metavar="N", help="runs per input (default 5)")
    p = experiment("facts", run_facts, "does it use its tools, or answer from memory?")
    p.add_argument("--times", type=whole(1), default=3, metavar="N", help="runs per number, name or date (default 3)")
    p = experiment("check", run_check, "did it get worse? exits 1 if so", recorded=False)
    p.add_argument("--save", action="store_true", help="make these results the new baseline")
    p.add_argument("--times", type=whole(1), default=5, metavar="N", help="runs per input (default 5)")
    p = command("show", run_show, "the steps of a run")
    p.add_argument("id", nargs="?", help="default: the latest recording")
    p.add_argument("--step", type=whole(0), metavar="N", help="what went into this step, and what came out")

    args = parser.parse_args(argv)
    try:
        sys.exit(args.go(args, str(Path(args.dir or default_dir()).resolve())))
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception as err:
        if isinstance(err, ValueError):
            print(f"shorn: {err}", file=sys.stderr)
        else:
            traceback.print_exc()
        sys.exit(2 if args.command == "check" else 1)  # for check, 1 means "got worse"
