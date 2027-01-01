"""Finds tools that run for real while an agent is tested, although they should answer from the recording."""
from .engine import replayable, wrapped


def _objects(v):
    if isinstance(v, dict):
        yield v
        v = v.values()
    elif not isinstance(v, list):
        return
    for x in v:
        yield from _objects(x)


def _asked_for(s):
    """The tools a model reply asked for: call id -> tool name."""
    calls = {}
    for x in _objects([s.get("output"), s.get("chunks")]):
        function = x.get("function")
        if x.get("type") == "tool_use" and x.get("id"):
            calls[x["id"]] = x.get("name")
        elif x.get("type") == "function_call" and x.get("call_id"):
            calls[x["call_id"]] = x.get("name")
        elif x.get("id") and isinstance(function, dict) and function.get("name"):
            calls[x["id"]] = function["name"]
    return calls


def _answered_in(s):
    """The call ids whose results were sent to a model."""
    ids = set()
    for x in _objects(s.get("input")):
        if x.get("type") == "tool_result":
            ids.add(x.get("tool_use_id"))
        elif x.get("role") == "tool":
            ids.add(x.get("tool_call_id"))
        elif x.get("type") == "function_call_output":
            ids.add(x.get("call_id"))
    return ids


def unwrapped(spans):
    """Tools the model got an answer from, with no step recorded in between. Most likely they are used without tool()."""
    models = [s for s in spans if s["kind"] == "llm"]
    names = {s["name"] for s in spans}
    missing = []
    for i, s in enumerate(models):
        calls = _asked_for(s)
        later = next(((m["seq"], ids) for m in models[i + 1:] if (ids := _answered_in(m)) & calls.keys()), None)
        if not later:
            continue
        seq, ids = later
        # A model can ask for a tool that does not exist. The agent then answers with an error, and nothing ran.
        request = (s.get("input") or [None])[0] if isinstance(s.get("input"), list) else None
        offered = {t.get("name") or (t.get("function") or {}).get("name") for t in (request or {}).get("tools") or []}
        ran = [name for call, name in calls.items() if call in ids and name in offered]
        steps = sum(1 for x in spans if x["kind"] != "llm" and s["seq"] < x["seq"] < seq)
        # As many steps as calls: they are recorded, perhaps under another name.
        if steps < len(ran):
            missing += [name for name in ran if name not in names and name not in missing]
    return missing


def guard_frozen(spans, freeze):
    """Stops everything when a tool that must never run could."""
    loose = [n for n in unwrapped(spans) if n in freeze and n not in wrapped]
    if loose:
        raise ValueError(f"{', '.join(loose)}: in freeze, but not wrapped with tool(), so tests would run it for real. Wrap it, and record again")
    for s in spans:
        if s["name"] in freeze and s.get("lossy"):
            raise ValueError(f"{s['name']} is in freeze, but returns a {s['lossy']}, which a recording cannot give back. Return plain data (dict, list, str, numbers), and record again")


def _reason(s, base):
    same = [x for x in base["spans"] if x["kind"] == s["kind"] and x["name"] == s["name"]]
    exact = [x for x in same if x.get("inputHash") == s.get("inputHash")]
    if not same:
        return "not in the recording"
    if any(x.get("lossy") for x in same):
        return f"it returns a {next(x['lossy'] for x in same if x.get('lossy'))}, which a recording cannot give back"
    if not exact:
        return "called with something new"
    if any(y.get("parent") == x["id"] for x in exact for y in base["spans"]):
        return "it has steps inside it, so its own code runs again"
    if any(x.get("status") != "ok" for x in exact):
        return "it failed in the recording"
    if not any(replayable(x, x["kind"], x["name"]) for x in exact):
        return "its result was too big to keep"
    return "called more often than in the recording"


class Watch:
    """Collects the tools that ran for real over many reruns."""

    def __init__(self):
        self.real, self.loose = {}, []

    def add(self, run_id, spans, base):
        seen = set()
        for s in spans:
            if s["kind"] != "tool" or s.get("replayed") or s.get("overridden"):
                continue
            if s["name"] not in self.real:
                before = [x for x in base["spans"] if x["kind"] == "tool" and x["name"] == s["name"]]
                nth = sum(1 for x in spans if x["kind"] == "tool" and x["name"] == s["name"] and x["seq"] < s["seq"])
                recorded = before[min(nth, len(before) - 1)].get("input") if before else None
                self.real[s["name"]] = {"name": s["name"], "calls": 0, "runs": 0, "reason": _reason(s, base), "example": run_id, "input": s.get("input"), "recorded": recorded}
            found = self.real[s["name"]]
            found["calls"] += 1
            found["runs"] += s["name"] not in seen
            seen.add(s["name"])
        self.loose += [n for n in unwrapped(spans) if n not in self.loose]

    def report(self):
        return {**({"realTools": list(self.real.values())} if self.real else {}), **({"unwrapped": self.loose} if self.loose else {})}
