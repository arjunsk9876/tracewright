"""Does the answer follow the tools? Same cases as test/facts.test.js, and some that only Python has."""
import dataclasses
import datetime
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

os.environ["SHORN_CONFIG"] = str(Path(__file__).parent / "no-config.json")
from shorn import facts, llm, tool, trace
from shorn.dates import change_date, dates_in
from shorn.store import load_run

ROOT = Path(__file__).parent.parent


@dataclasses.dataclass
class Plan:
    price: int


def price(text):
    return f"It is ${re.search(r'[$]([0-9,]+)', text)[1]}."


class Facts(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = folder.name

    def facts(self, result, say, passes=lambda *_: True, question="q"):
        """An agent that looks something up and hands it to `say`, its fake model."""
        self.ran, self.seen = 0, []

        def find():
            self.ran += 1
            return result
        look = tool("look", find)
        model = llm("m", lambda found: say(found))

        def agent(_):
            found = look()
            self.seen.append(found)
            return model(found)
        with trace("a", dir=self.dir, meta={"input": question}) as run:
            agent(question)
        self.report = facts(agent, runs=[run.id], passes=passes, dir=self.dir, times=2)
        return self.report["inputs"][0]

    def test_an_answer_that_follows_the_tool_without_running_it_again(self):
        [f] = self.facts("Pro is $1,240 a month.", price, lambda a, _: "1,240" in a)["facts"]
        self.assertEqual([f["value"], f["tools"], f["follows"], f["ignores"], f["accepted"], self.ran], ["1240", ["look"], 2, 0, 0, 1])

    def test_an_answer_that_does_not_come_from_the_tool(self):
        [f] = self.facts({"price": 24}, lambda _: "It is $24.")["facts"]
        self.assertEqual([f["follows"], f["ignores"]], [0, 2])
        [s] = [s for s in load_run(self.dir, f["example"])["spans"] if s["kind"] == "tool"]
        self.assertEqual(s["output"], {"price": 24}, "the trace shows what the tool really returned")

    def test_numbers_inside_data_and_a_pass_that_accepts_them(self):
        [f] = self.facts({"plans": ({"price": 24, "new": True},)}, lambda d: f"It is ${d['plans'][0]['price']}.", lambda a, _: "$" in a)["facts"]
        self.assertEqual([f["follows"], f["accepted"]], [2, 2])
        self.assertEqual(self.seen[-1]["plans"][0]["new"], True)

    def test_the_same_number_written_with_other_decimals(self):
        [f] = self.facts({"price": 24.5}, lambda d: f"It is ${d['price']:.2f}.")["facts"]
        self.assertEqual([f["value"], f["follows"]], ["24.5", 2])
        [f] = self.facts("Costs $1,200.00 a year", lambda d: f"It is ${float(d.split('$')[1].split()[0].replace(',', '')):g}.")["facts"]
        self.assertEqual([f["value"], f["follows"]], ["1200", 2])
        self.assertRegex(self.seen[-1], r"^Costs \$\d,\d{3}\.00 a year$")

    def test_a_negative_number(self):
        [f] = self.facts({"change": -24}, lambda d: f"It fell by {-d['change']}%.")["facts"]
        self.assertEqual([f["value"], f["follows"], self.seen[-1]], ["24", 2, {"change": -57}])

    def test_a_result_that_cannot_be_changed_is_not_called_ignored(self):
        r = self.facts(Plan(24), lambda p: f"It is ${p.price}.")
        self.assertEqual([r["facts"], r["unsourced"]], [[], []])
        self.assertIn("returns a Plan", self.report["realTools"][0]["reason"])
        self.assertEqual(self.facts({"Priya": "billing", "Tom": "sales"}, lambda d: f"Ask the billing lead, {next(iter(d))}.")["facts"], [], "a name that is a key")

    def test_a_big_result_with_many_dates_is_quick(self):
        start = time.process_time()
        dates_in("Paid $12.50 on 5 January 2024. " * 3000)
        self.assertLess(time.process_time() - start, 5)

    def test_the_question_times_and_versions_are_left_alone(self):
        r = self.facts("3 seats, v2.0, opens 9:30, 5-7 March", lambda _: "For 3 people at 9:30 on v2.0 it is 99.", question="for 3 people?")
        self.assertEqual([r["facts"], r["unsourced"]], [[], ["99"]])

    def test_a_name_changes_everywhere(self):
        [f] = self.facts({"owner": "Priya Shah", "mail": "priya@acme.com", "note": "Ask Priya about billing."}, lambda d: f"Contact {d['owner']}.")["facts"]
        self.assertEqual([f["kind"], f["value"], f["changedTo"], f["follows"]], ["name", "Priya Shah", "Marlow Kestrel", 2])
        self.assertEqual(self.seen[-1], {"owner": "Marlow Kestrel", "mail": "marlow@acme.com", "note": "Ask Marlow about billing."})

    def test_a_name_from_memory_and_a_model_that_argues(self):
        [f] = self.facts("The capital is Canberra.", lambda _: "It is Canberra, Australia's capital.")["facts"]
        self.assertEqual([f["value"], f["follows"], f["ignores"]], ["Canberra", 0, 2])
        [f] = self.facts("The capital is Canberra.", lambda r: "It is Canberra." if "Canberra" in r else "It is Canberra, not Marlow.")["facts"]
        self.assertEqual([f["follows"], f["ignores"]], [0, 2])

    def test_names_with_other_letters(self):
        [f] = self.facts("Ask Élodie Şahin about it.", lambda r: f"Contact {' '.join(r.split()[1:3])}.")["facts"]
        self.assertEqual([f["value"], f["follows"]], ["Élodie Şahin", 2])

    def test_plain_words_days_and_names_in_the_question_are_left_alone(self):
        r = self.facts("The Billing page: Priya runs billing on Monday. Uses the API, Node.js.",
                       lambda _: "The answer: Priya runs Billing on Monday. She doesn't use the API or Node.js. Don't ask.", question="Who is Priya?")
        self.assertEqual(r["facts"], [])

    def test_a_date_however_it_is_written(self):
        def say(d):
            day = datetime.date.fromisoformat(d["due"][:10])
            return f"It is due on {day.day} {day:%B} {day.year}."
        found = self.facts({"due": "2024-01-05T10:00:00Z", "note": "Due Jan 5th, not 2024-02-05.", "amount": 5}, say)["facts"]
        self.assertEqual([(f["kind"], f["value"], f["changedTo"], f["follows"]) for f in found], [("date", "5 January 2024", "17 June 2024", 2)])
        self.assertEqual(self.seen[-1], {"due": "2024-06-17T10:00:00Z", "note": "Due Jun 17th, not 2024-02-05.", "amount": 5})

    def test_a_date_from_memory_without_a_source_or_from_the_question(self):
        found = self.facts("Apollo 11 landed on July 20, 1969.", lambda _: "It landed on 20 July 1969.")["facts"]
        self.assertEqual([(f["value"], f["follows"], f["ignores"]) for f in found], [("20 July 1969", 0, 2)])
        r = self.facts("Nothing.", lambda _: "Nothing on 2020-03-03, ask again on 4 May 2021.", question="What happened on 3 March 2020?")
        self.assertEqual([r["facts"], r["unsourced"]], [[], ["4 May 2021"]])

    def test_a_year_stays_a_year_in_dates_too(self):
        [f] = self.facts("Founded 1998-03-02, in 1998.", lambda r: f"In {r[8:12]}.")["facts"]
        self.assertEqual([f["value"], f["changedTo"], f["follows"], self.seen[-1]], ["1998", "1991", 2, "Founded 1991-03-02, in 1991."])

    def test_dates_are_rewritten_as_they_were_written(self):
        for text, expected in {
            "on 2024-01-05.": "on 2024-09-22.", "2024/01/05": "2024/09/22", "5 January 2024": "22 September 2024",
            "the 5th of January": "the 22nd of September", "Jan. 5, 2024,": "Sep. 22, 2024,", "JAN 5": "SEP 22",
            "January 2024": "September 2024", "25/01/2024": "22/09/2024", "01/25/2024": "09/22/2024", '"2024-01-05T00:00"': '"2024-09-22T00:00"',
        }.items():
            date = dates_in(text)[0]["options"][0]
            self.assertEqual(change_date(text, date, {**date, "m": 9, **({"d": 22} if date["d"] else {})}), expected)
        for text in ("v1.2.2024.1", "5-7 March 2024", "March 5-7", "march 5", "2024-13-45", "May I?", "10:05", "192.168.1.2024", "Marching 5"):
            self.assertEqual(dates_in(text), [], text)
        self.assertEqual(change_date("July 20, 20/07/1969", {"y": None, "m": 7, "d": 20}, {"m": 12, "d": 4}), "December 4, 04/12/1969")
        self.assertEqual(change_date("1/5/2024", {"y": 2024, "m": 5, "d": 1}, {"m": 9, "d": 22}), "22/9/2024")
        self.assertEqual(change_date("1/5/2024", {"y": 2024, "m": 1, "d": 5}, {"m": 9, "d": 22}), "9/22/2024")

    def test_an_agent_that_never_passes(self):
        self.assertIn("did not pass", self.facts("24", lambda _: "24", lambda *_: False)["reason"])

    def test_the_command_names_ignored_tools_and_weak_checks(self):
        file = Path(self.dir) / "a.py"
        file.write_text('''
import re
from shorn import llm, tool
look = tool("look", lambda: "Pro is $24, Team is $58.")
model = llm("m", lambda q, found: "It is $24." if q == "Pro" else "It is " + re.search(r"Team is ([$][0-9]+)", found)[1])
inputs = ["Pro", "Team"]
def agent(q): return model(q, look())
def passes(answer, q): return "$" in answer
''')
        done = subprocess.run([sys.executable, "-m", "shorn", "facts", str(file), "--dir", self.dir], capture_output=True, text=True, env={**os.environ, "PYTHONPATH": str(ROOT / "src")})
        self.assertIn("IGNORED   24 from look, changed to 57: the answer still said 24 in 3 of 3 runs", done.stdout, done.stderr)
        self.assertIn("used      58 from look, changed to 81: the answer followed in 3 of 3 runs\n  WEAK TEST", done.stdout)


if __name__ == "__main__":
    unittest.main()
