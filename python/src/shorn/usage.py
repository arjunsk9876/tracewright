"""Tokens and what they cost."""
import json
import os
import re
import sys
from pathlib import Path


def norm_usage(u):
    """Anthropic's and OpenAI's token counts as { input, output, cacheRead?, cacheWrite? }. input counts only uncached tokens."""
    if not isinstance(u, dict):
        return None

    def first(*keys):
        return next((u[k] for k in keys if u.get(k) is not None), None)

    sent, output = first("input_tokens", "prompt_tokens"), first("output_tokens", "completion_tokens")
    if sent is None and output is None:
        return None
    # Anthropic reports cache tokens beside input_tokens; OpenAI counts them inside it.
    inside = ((first("prompt_tokens_details", "input_tokens_details") or {}).get("cached_tokens")) or 0
    read = first("cache_read_input_tokens")
    read = inside if read is None else read
    write = first("cache_creation_input_tokens") or 0
    return {
        "input": max(0, (sent or 0) - inside), "output": output or 0,
        **({"cacheRead": read} if read else {}), **({"cacheWrite": write} if write else {}),
    }


def total_tokens(u):
    return sum(u.get(k) or 0 for k in ("input", "output", "cacheRead", "cacheWrite")) if u else 0


def _p(sent, output, read):
    return {"input": sent, "output": output, "cacheRead": read, "cacheWrite": sent * 1.25}


# Claude API list prices, USD per 1M tokens, the same as in src/prices.js (checked 2026-12-29).
CLAUDE = {
    "claude-fable-5-2": _p(8, 40, 0.2),
    "claude-fable-5-1": _p(10, 50, 0.25),
    "claude-fable-5": _p(10, 50, 1),
    "claude-opus-5-6": _p(4, 20, 0.2),
    "claude-opus-5-5": _p(4, 20, 0.2),
    "claude-opus-5": _p(5, 25, 0.5),
    "claude-opus-4-8": _p(5, 25, 0.5),
    "claude-opus-4-7": _p(5, 25, 0.5),
    "claude-opus-4-6": _p(5, 25, 0.5),
    "claude-opus-4-5": _p(5, 25, 0.5),
    "claude-opus-4-1": _p(15, 75, 1.5),
    "claude-sonnet-5-6": _p(2, 10, 0.1),
    "claude-sonnet-5-5": _p(2, 10, 0.1),
    "claude-sonnet-5": _p(2, 10, 0.2),
    "claude-sonnet-4-6": _p(3, 15, 0.3),
    "claude-sonnet-4-5": _p(3, 15, 0.3),
    "claude-haiku-5-5": _p(0.1, 0.5, 0.01),
    "claude-haiku-4-5": _p(1, 5, 0.1),
}
HAIKU_5_5_LONG = _p(0.5, 2.5, 0.05)  # when the whole prompt is over 100k tokens


def own_prices():
    """Prices set with `shorn plan price` in the JavaScript version, or by hand in the same file."""
    path, old = Path.home() / ".shorn" / "config.json", Path.home() / ".tracewright" / "config.json"
    if os.environ.get("SHORN_CONFIG"):
        path = Path(os.environ["SHORN_CONFIG"])
    elif old.exists() and not path.exists():
        path = old  # shorn was called tracewright at first
    try:
        return json.loads(path.read_text(encoding="utf-8")).get("prices") or {}
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, AttributeError) as err:
        print(f"shorn: ignoring {path}: {err}", file=sys.stderr)  # must not break the traced agent
        return {}


def cost_of(prices, model, usage):
    if not model or not usage:
        return None
    p = prices.get(model)
    if not p:
        name = re.sub(r"-(\d{8}|latest)$", "", str(model))
        p = CLAUDE.get(name)
        if name == "claude-haiku-5-5" and total_tokens({**usage, "output": 0}) > 100_000:
            p = HAIKU_5_5_LONG
    if not p:
        return None
    sent = p.get("input") or 0
    return (
        usage["input"] * sent + usage["output"] * (p.get("output") or 0)
        + (usage.get("cacheRead") or 0) * p.get("cacheRead", sent) + (usage.get("cacheWrite") or 0) * p.get("cacheWrite", sent)
    ) / 1e6
