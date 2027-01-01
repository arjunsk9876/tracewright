"""Run files: one JSONL file per run, in the format of the JavaScript version."""
import json
import os
import re
from pathlib import Path

from .plain import dumps
from .usage import total_tokens

EXPERIMENTS = ("prune", "blame", "flaky", "check", "slim", "facts")


def default_dir():
    if os.environ.get("SHORN_DIR"):
        return os.environ["SHORN_DIR"]
    new, old = Path.cwd() / ".shorn", Path.cwd() / ".tracewright"
    return str(old if old.exists() and not new.exists() else new)  # shorn was called tracewright at first


def _file(folder, run_id):
    if not re.fullmatch(r"[\w.-]+", run_id, re.ASCII):
        raise ValueError(f"invalid run id: {run_id}")
    return Path(folder) / "runs" / f"{run_id}.jsonl"


def append_event(folder, run_id, event):
    file = _file(folder, run_id)
    file.parent.mkdir(parents=True, exist_ok=True)
    with open(file, "a", encoding="utf-8") as f:
        f.write(dumps(event) + "\n")


def load_run(folder, run_id):
    """One run: a dict with its spans in order. None if there is no such run."""
    file = _file(folder, run_id)
    if not file.exists():
        return None
    run = {"id": run_id, "name": run_id, "start": 0, "end": None, "status": "running", "error": None, "meta": {}, "spans": []}
    spans = {}
    pid = None
    for line in file.read_text(encoding="utf-8").split("\n"):
        try:
            event = json.loads(line)
        except ValueError:
            continue  # a torn last line while the run is still writing
        kind = event.get("t")
        if kind == "run":
            run.update(name=event["name"], start=event["start"], meta=event.get("meta") or {})
            pid = event.get("pid")
        elif kind == "span_start":
            spans.setdefault(event["id"], {**event, "t": "span", "status": "running", "end": None})
        elif kind == "span":
            spans[event["id"]] = {**spans.get(event["id"], {}), **event}
        elif kind == "run_end":
            run.update(end=event["end"], status=event["status"], error=event.get("error"))
    run["spans"] = sorted(spans.values(), key=lambda s: s["seq"])
    if run["status"] == "running" and pid and not _alive(pid):
        run["status"] = "interrupted"
        run["end"] = max([run["start"], *(s["end"] or s["start"] for s in run["spans"])])
        for s in run["spans"]:
            if s["status"] == "running":
                s.update(status="interrupted", end=run["end"])
    return run


def _alive(pid):
    if os.name == "nt":
        return True  # os.kill would end the process there
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        pass
    return True


def must_load(folder, run_id):
    run = load_run(folder, run_id)
    if run is None:
        raise ValueError(f"run not found: {run_id}")
    return run


def own_runs(folder):
    """Runs you recorded, newest first, leaving out the reruns that tests make."""
    runs = [load_run(folder, f.stem) for f in (Path(folder) / "runs").glob("*.jsonl")]
    return sorted((r for r in runs if not any(r["meta"].get(e) for e in EXPERIMENTS)), key=lambda r: r["start"], reverse=True)


def spent_by(run):
    """(tokens, cost or None) of one run."""
    costs = [s["cost"] for s in run["spans"] if isinstance(s.get("cost"), (int, float))]
    return sum(total_tokens(s.get("usage")) for s in run["spans"]), sum(costs) if costs else None
