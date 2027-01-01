"""Turning any value into plain JSON, and noticing when that loses something."""
import dataclasses
import json
import math
import re
import traceback
from enum import Enum


def dumps(value):
    return json.dumps(value, separators=(",", ":"))


class _Plainer:
    def __init__(self):
        self.lossy = None  # the first type that JSON cannot give back
        self.path = []

    def lose(self, value):
        self.lossy = self.lossy or type(value).__name__

    def turn(self, v):
        if v is None or type(v) in (bool, int, str):
            return v
        if isinstance(v, float):
            if math.isfinite(v):
                return float(v)
            self.lose(v)
            return None
        if any(v is x for x in self.path):
            self.lose(v)
            return "[Circular]"
        self.path.append(v)
        try:
            return self.inside(v)
        finally:
            self.path.pop()

    def inside(self, v):
        if isinstance(v, (list, tuple)):
            if type(v) not in (list, tuple):
                self.lose(v)
            return [self.turn(x) for x in v]
        if isinstance(v, dict):
            if type(v) is not dict or any(type(k) is not str for k in v):
                self.lose(v)
            return {k if type(k) is str else str(k): self.turn(x) for k, x in v.items()}
        self.lose(v)
        if isinstance(v, BaseException):
            return {"name": type(v).__name__, "message": str(v), "stack": "".join(traceback.format_exception(type(v), v, v.__traceback__))}
        if isinstance(v, Enum):
            return self.turn(v.value)
        if isinstance(v, str):
            return str(v)
        if dataclasses.is_dataclass(v) and not isinstance(v, type):
            return {f.name: self.turn(getattr(v, f.name)) for f in dataclasses.fields(v)}
        if callable(getattr(v, "model_dump", None)) and not isinstance(v, type):  # pydantic
            try:
                return self.turn(v.model_dump(mode="json", exclude_unset=True))
            except Exception:
                pass
        try:
            # An address in memory would make the same value look different every run.
            return re.sub(r" at 0x[0-9a-fA-F]+", "", repr(v))
        except Exception:
            return f"<{type(v).__name__}>"


def to_plain(value):
    """(the value as plain JSON data, the name of a type that JSON cannot give back or None)"""
    plainer = _Plainer()
    return plainer.turn(value), plainer.lossy


def capped(value, limit):
    """Plain data as it is, or only a preview when it is too big to keep."""
    text = dumps(value)
    return value if len(text) <= limit else {"__truncated": True, "length": len(text), "preview": text[:limit]}
