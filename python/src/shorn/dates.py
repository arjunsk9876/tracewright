"""Finds dates in text, and swaps one for another without changing how it is written. A date is {"y", "m", "d"}; y and d can be None."""
import re

MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
MONTH = "(" + "|".join(f"{m}|{m.upper()}|{m[:3]}|{m[:3].upper()}" for m in MONTHS) + r"|Sept)(?![^\W\d_])"
START = r"(?<!\w)(?<![0-9][./–-])"
END = r"(?![0-9]|[–-][0-9]|[.:/][0-9])"


def _month(text):
    return next(i for i, m in enumerate(MONTHS, 1) if m[:3].lower() == text[:3].lower())


def _like(old, n):
    return f"{n:02}" if old.startswith("0") else str(n)  # "20 July" becomes "4 July", "05 July" "04 July"


def _ordinal(n):
    return {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th") if n not in (11, 12, 13) else "th"


def _month_like(old, m):
    name = MONTHS[m - 1] if len(old) > 3 and old.lower() != "sept" else MONTHS[m - 1][:3]
    return name.upper() if old.isupper() else name


def _date(y, m, d, **more):
    return {"y": y and int(y), "m": int(m), "d": d and int(d), **more}


def _write_numeric(g, to):
    pad = "02" if len(g[0]) + len(g[2]) == 4 else ""
    first, second = (to["d"], to["m"]) if to.get("dayFirst") else (to["m"], to["d"])
    return f"{first:{pad}}{g[1]}{second:{pad}}{g[1]}{to['y']}"


# Each form: a pattern, what its groups can mean, and how to write another date the same way. Ranges ("5-7 March") are left alone.
FORMS = [(re.compile(find), read, write) for find, read, write in [
    (  # 2024-01-05, also before a time
        START + r"([0-9]{4})([-/])([0-9]{2})\2([0-9]{2})(?![0-9]|[-/][0-9])",
        lambda g: [_date(g[0], g[2], g[3])],
        lambda g, to: f"{to['y']}{g[1]}{to['m']:02}{g[1]}{to['d']:02}",
    ),
    (  # 1/5/2024 or 05.01.2024: the 5th of January, or the 1st of May
        START + r"([0-9]{1,2})([/.])([0-9]{1,2})\2([0-9]{4})" + END,
        lambda g: [_date(g[3], g[0], g[2]), _date(g[3], g[2], g[0], dayFirst=True)],
        _write_numeric,
    ),
    (  # 5 January 2024, 5th of January
        START + r"([0-9]{1,2})(st|nd|rd|th)?( of)? " + MONTH + r"(\.?,? ([0-9]{4})" + END + ")?",
        lambda g: [_date(g[5], _month(g[3]), g[0])],
        lambda g, to: f"{_like(g[0], to['d'])}{_ordinal(to['d']) if g[1] else ''}{g[2] or ''} {_month_like(g[3], to['m'])}{g[4] or ''}",
    ),
    (  # January 5, 2024, Jan. 5th
        r"(?<!\w)" + MONTH + r"(\.?) ([0-9]{1,2})(st|nd|rd|th)?(?![^\W_]|[–-][0-9]|[.:/][0-9]|,[0-9])(,? ([0-9]{4})" + END + ")?",
        lambda g: [_date(g[5], _month(g[0]), g[2])],
        lambda g, to: f"{_month_like(g[0], to['m'])}{g[1]} {_like(g[2], to['d'])}{_ordinal(to['d']) if g[3] else ''}{g[4] or ''}",
    ),
    (  # January 2024
        r"(?<!\w)" + MONTH + r"(\.?,? )([0-9]{4})" + END,
        lambda g: [_date(g[2], _month(g[0]), None)],
        lambda g, to: f"{_month_like(g[0], to['m'])}{g[1]}{g[2]}",
    ),
]]
DAY_BEFORE = re.compile(r"[0-9](?:st|nd|rd|th)?(?: of)? $")


def dates_in(text):
    """Every date in a text: [{at, raw, options, write}]. `options` has two entries when day and month could be either way round."""
    found, taken = [], bytearray(len(text))
    for find, read, write in FORMS:
        for match in find.finditer(text):
            groups = match.groups()
            options = [o for o in read(groups) if 1 <= o["m"] <= 12 and (o["d"] is None or 1 <= o["d"] <= 31)]
            if not options or any(taken[match.start():match.end()]):
                continue
            if options[0]["d"] is None and DAY_BEFORE.search(text[max(0, match.start() - 8):match.start()]):
                continue  # the end of a range
            taken[match.start():match.end()] = b"\1" * len(match[0])
            found.append({"at": match.start(), "raw": match[0], "options": options, "write": lambda to, w=write, g=groups: w(g, to)})
    return sorted(found, key=lambda f: f["at"])


def same_date(found, wanted):
    """Does `found` say at least what `wanted` says? A missing year fits any year."""
    return (found["m"] == wanted["m"] and wanted["d"] in (None, found["d"])
            and (wanted["y"] is None or found["y"] is None or found["y"] == wanted["y"]))


def has_date(text, wanted):
    return any(same_date(o, wanted) for f in dates_in(text) for o in f["options"])


def _replace(text, change, between=lambda part: part):
    """The text with something else in place of its dates, and of the parts between them."""
    out, end = "", 0
    for date in dates_in(text):
        out += between(text[end:date["at"]]) + change(date)
        end = date["at"] + len(date["raw"])
    return out + between(text[end:])


def outside_dates(text, change):
    return _replace(text, lambda date: date["raw"], change)


def without_dates(text):
    return _replace(text, lambda date: " - ")


def other_date(date, texts):
    """Another date in the same year, that none of the texts mention."""
    for i in range(11):
        other = {"y": date["y"], "m": (date["m"] + 4 + i) % 12 + 1, "d": date["d"] and (date["d"] + 11 + i) % 28 + 1}
        if other["m"] != date["m"] and not any(has_date(text, other) for text in texts):
            return other
    return None


def change_date(text, old, new):
    """Puts `new` in place of `old`, however it is written."""
    def change(date):
        match = next((o for o in date["options"] if same_date(o, old)), None)
        if not match:
            return date["raw"]
        return date["write"]({**match, "m": new["m"], "d": new.get("d") or (match["d"] and min(match["d"], 28))})
    return _replace(text, change)


def change_year(text, old, new):
    """Changes only the year, in every date of that year."""
    return _replace(text, lambda date: date["raw"].replace(str(old), str(new)) if date["options"][0]["y"] == old else date["raw"])
