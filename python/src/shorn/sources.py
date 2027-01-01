"""Does an answer come from the tools, or from somewhere else? Changes what the tools return, and sees whether the answer follows."""
import json
import re

from .dates import change_date, change_year, dates_in, has_date, other_date, outside_dates, same_date, without_dates
from .experiments import MAX_COST, MAX_RERUNS, LimitReached, Meter, Rerunner
from .plain import to_plain
from .store import default_dir, must_load

# Whole numbers and decimals that stand alone: not part of a word, a date, a time or a version.
NUMBER = re.compile(r"(?<!\w)(?<![0-9][.,:/-])[0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?(?!\w|[.,:/-][0-9])")


def _text(v):
    return v if isinstance(v, str) else "" if v is None else json.dumps(to_plain(v)[0], ensure_ascii=False, separators=(",", ":"))


def _value(number):
    """One way to write a number: "1,200.50" and "1200.5" are the same."""
    number = number.replace(",", "")
    return number.rstrip("0").rstrip(".") if "." in number else number


def _numbers(text):
    return [_value(n) for n in NUMBER.findall(without_dates(text))]


def _numbers_in(text):
    """Every number, and the year of every date."""
    return {*_numbers(text), *(str(d["options"][0]["y"]) for d in dates_in(text) if d["options"][0]["y"])}


def _is_year(number):
    return re.fullmatch(r"(19|20)[0-9]{2}", number)


def _other_than(number, taken):
    """Another number of the same length that appears nowhere in `taken`. Something that can be a year stays one."""
    for by in range(3, 12):
        if _is_year(number):
            other = str(int(number) - by - 4)
        else:
            other = "".join(c if c == "." else str((int(c) + by) % 10 or (1 if i == 0 else 0)) for i, c in enumerate(number))
        if other not in (number, *taken) and _value(other) == other:
            return other
    return None


def _map(v, text, number=lambda n: n):
    """The same value with `text` applied to every string in it and `number` to every number. Objects stay as they are."""
    if type(v) is str:
        return text(v)
    if type(v) in (int, float):
        return number(v)
    if type(v) in (list, tuple):
        return type(v)(_map(x, text, number) for x in v)
    if type(v) is dict:
        return {k: _map(x, text, number) for k, x in v.items()}
    return v


def _change_number(value, number, other):
    def in_text(text):
        def swap(match):
            if _value(match[0]) != number:
                return match[0]
            digits = iter(other.replace(".", ""))
            return re.sub("[0-9]", lambda d: next(digits, d[0]), match[0])  # zeros after the last digit stay
        if _is_year(number):
            text = change_year(text, int(number), other)
        return outside_dates(text, lambda part: NUMBER.sub(swap, part))

    def in_number(n):
        return n if _value(repr(abs(n))) != number else type(n)(float(other) if type(n) is float else int(other)) * (-1 if n < 0 else 1)
    return _map(value, in_text, in_number)


# A capitalised word with a small letter in it: Priya, GitHub, O'Brien. Not API, Don't or Node.js.
_LETTERS = [chr(c) for c in range(0x2000)]  # re has no class for capitals, and the scripts that have them are in here
UP, LOW = ("".join(c for c in _LETTERS if f(c)) for f in (str.isupper, str.islower))
NAME = re.compile(rf"(?<!\w)(?=[{UP}][^\W_]*[{LOW}]|[{UP}]['’])[{UP}][^\W_]*(?:['’-][{UP}][^\W_]*)*(?!\w|['’](?!s(?![^\W\d_]))[^\W\d_]|\.[^\W\d_])")
NOT_NAMES = set("""the this that these those there it its you your we our they their he she his her if for from in on at to as
by an and or but so no not yes all any each when where what who how why with is are was can will please note sorry
monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september
october november december""".split())
STAND_INS = ["Marlow", "Kestrel", "Tindall", "Brennick", "Osterly", "Halden", "Corvane", "Wexley"]


def _has_word(text, word, flags=0):
    return re.search(rf"(?<!\w){re.escape(word)}(?!\w)", text, flags) is not None


def _capitalised(text):
    """Runs of capitalised words, each as [(word, at)]."""
    runs, end = [], -1
    for match in NAME.finditer(text):
        if runs and match.start() == end + 1 and text[end] == " ":
            runs[-1].append((match[0], match.start()))
        else:
            runs.append([(match[0], match.start())])
        end = match.end()
    return runs


def _mid_sentence(text):
    """Words that are capitalised where a sentence does not start, or that are a whole value in some data."""
    words = set()
    for run in _capitalised(text):
        last, at_last = run[-1]
        quoted = text[run[0][1] - 1:run[0][1]] == '"' and text[at_last + len(last):][:1] == '"'
        words.update(w for i, (w, at) in enumerate(run) if i or quoted or re.search(r"[^\W_] $|[,;:(&] $", text[max(0, at - 2):at]))
    return words


def _names_from(answer, sources, question):
    """Names in the answer that a tool result also has, longest first match: "Ask Priya Shah" gives "Priya Shah"."""
    texts = [answer, *sources]
    sure = set().union(*map(_mid_sentence, texts))

    def usable(word):
        # A word that is also written small is a plain word. "priya@acme.com" does not count.
        small = re.compile(rf"(?<![\w@./-]){re.escape(word.lower())}(?![\w@/-])")
        return word.lower() not in NOT_NAMES and not _has_word(question, word, re.I) and not any(small.search(text) for text in texts)
    names = []
    for run in _capitalised(answer):
        words, i = [w for w, _ in run], 0
        while i < len(words):
            for to in range(min(len(words), i + 4), i, -1):
                part = words[i:to]
                name = " ".join(part)
                if all(map(usable, part)) and sure & set(part) and any(_has_word(text, name) for text in sources):
                    names.append(name)
                    i = to - 1
                    break
            i += 1
    # "Priya" is already tested by "Priya Shah".
    return [n for n in dict.fromkeys(names) if not any(o != n and _has_word(o, n) for o in names)]


def _change_name(value, words, others):
    """Swaps every word of a name, so "Priya", "Priya Shah" and "priya@acme.com" all stay in step."""
    swap = {w.lower(): o for w, o in zip(words, others)}

    def change(match):
        found, other = match[0], swap.get(match[0].lower(), match[0])
        return other.lower() if found.islower() else other.upper() if found.isupper() else other
    any_word = re.compile(rf"(?<!\w)(?:{'|'.join(map(re.escape, words))})(?!\w)", re.I)
    return _map(value, lambda text: any_word.sub(change, text))


def _candidates(answer, results, question):
    """What to change in the tool results, and how to recognise the old and the new value in a text: (list, without a source)."""
    found, unsourced = [], []
    sources = [(s["name"], _text(s["output"])) for s in results if not s.get("lossy")]
    fixed = [_text(s["output"]) for s in results if s.get("lossy")]  # objects, which cannot be changed
    texts = [answer, question, *fixed, *(text for _, text in sources)]

    def add(kind, value, changed, old, fresh, edit):
        # If the old value would still be there, in an object or as a key, an answer that has it proves nothing.
        if not any(map(old, fixed)) and not any(old(_text(edit(s["output"]))) for s in results if not s.get("lossy")):
            tools = list(dict.fromkeys(name for name, text in sources if old(text)))
            found.append(({"kind": kind, "value": value, "changedTo": changed, "tools": tools}, old, fresh, edit))

    taken = set().union(*map(_numbers_in, texts))
    for number in dict.fromkeys(_numbers(answer)):
        if number in _numbers_in(question):
            continue  # repeating the question proves nothing
        if not any(number in _numbers_in(text) for text in texts[2:]):
            unsourced.append(number)
        elif other := _other_than(number, taken):
            add("number", number, other, lambda t, n=number: n in _numbers_in(t), lambda t, o=other: o in _numbers_in(t),
                lambda v, n=number, o=other: _change_number(v, n, o))

    dates = []
    for d in dates_in(answer):
        if any(has_date(question, o) for o in d["options"]):
            continue
        date = next((o for o in d["options"] if any(has_date(text, o) for text in texts[2:])), None)
        if not date:
            unsourced.append(d["raw"])
        elif not any(same_date(x, date) for x in dates):
            dates.append(date)
            if other := other_date(date, texts):
                add("date", d["raw"], d["write"]({**date, **other}), lambda t, d=date: has_date(t, d), lambda t, o=other: has_date(t, o),
                    lambda v, d=date, o=other: _map(v, lambda t: change_date(t, d, o)))

    free = [w for w in STAND_INS if not any(_has_word(text, w, re.I) for text in texts)]
    for name in _names_from(without_dates(answer), texts[2:], question):
        words = list(dict.fromkeys(name.split(" ")))
        others = free[:len(words)]
        if len(others) == len(words):
            add("name", name, _change_name(name, words, others), lambda t, ws=words: any(_has_word(t, w) for w in ws),
                lambda t, os=others: any(_has_word(t, o) for o in os), lambda v, ws=words, os=others: _change_name(v, ws, os))
    return found, unsourced


def _results(spans):
    return [s for s in spans if s["kind"] == "tool" and s["status"] == "ok"]


def facts(agent, *, runs, passes, dir=None, times=3, freeze=(), max_cost=MAX_COST, max_reruns=MAX_RERUNS, on_run=None):
    """
    Every number, name and date in an answer that came from a tool is changed in the tool's result, and the agent is run
    again. If the answer changes with it, the agent used the tool. If the old one is still there, it came from
    somewhere else: the model's memory, or the prompt.

    Each input gets `facts`, a list of {kind, value, changedTo, tools, follows, ignores, unclear, accepted}, counted in
    runs. `accepted` is how many answers with the changed value still got past passes(). `unsourced` has the numbers and
    dates in the answer that no tool result and no question contained.
    """
    folder, meter = str(dir or default_dir()), Meter(max_cost, max_reruns)
    inputs, stopped = [], None
    for run_id in runs:
        base = must_load(folder, run_id)
        question = base["meta"].get("input")
        result = {"input": question, "facts": [], "unsourced": []}
        inputs.append(result)
        try:
            rerunner = Rerunner(agent, base, passes=passes, folder=folder, tries=1, freeze=freeze, label="facts", meter=meter)
            good = []
            rerunner.sample(3, until_pass=True, on_run=lambda r: r["ok"] and good.append(r))
            if not good:
                result["reason"] = "the agent did not pass in 3 runs, so there is no good answer to test"
                continue
            result["answer"] = to_plain(good[0]["answer"])[0]
            found, result["unsourced"] = _candidates(_text(good[0]["answer"]), _results(good[0]["spans"]), _text(question))
            for about, old, fresh, edit in found:
                fact = {**about, "follows": 0, "ignores": 0, "unclear": 0, "accepted": 0}
                result["facts"].append(fact)

                def note(r):
                    # An agent that picks its tools may not have met the changed value this time.
                    met, said = any(old(_text(s["output"])) for s in _results(r["spans"])), _text(r["answer"])
                    was, now = old(said), fresh(said)
                    # "It is Canberra, not Marlow": no tool said Canberra any more, so the model did. With a number, both can be chance.
                    unclear = not met or was == now and (fact["kind"] == "number" or not was)
                    verdict = "unclear" if unclear else "ignores" if was else "follows"
                    fact[verdict] += 1
                    if verdict == "ignores":
                        fact.setdefault("example", r["id"])
                    fact["accepted"] += verdict == "follows" and r["ok"]
                    if on_run:
                        on_run(verdict, r["id"])
                rerunner.sample(times, edit=edit, on_run=note)
        except LimitReached as err:
            stopped = str(err)
            break
    return {"inputs": inputs, **meter.totals(), **({"stopped": stopped} if stopped else {})}
