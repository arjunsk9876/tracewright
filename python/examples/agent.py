# A check file: agent(input) does the work, passes(answer, input) says whether the answer is good.
# The tools and the model are fakes, so this runs without API keys and spends nothing.
import re
import time

from tracewright import llm, tool

FILLER = "".join(f"Paragraph {i} is about something else entirely.\n" for i in range(1, 31))


@tool
def search_docs(plan):
    time.sleep(0.04)
    return f"{FILLER}The Pro plan is $20 a month.\nThe Team plan is $50 a month.\n{FILLER}"


@tool
def search_news(plan):
    time.sleep(0.12)
    return FILLER


@llm
def ask(prompt):  # a fake model. With a real one, use wrap() instead
    if prompt.startswith("Which plan"):
        return "Pro" if "Pro" in prompt else "Team"
    plan = re.match(r"Price of (\w+)", prompt)[1]
    price = re.search(rf"The {plan} plan is (\$\d+)", prompt)
    return f"{plan} costs {price[1]} a month." if price else "I do not know."


inputs = ["How much is Pro?", "What does Team cost?"]


def agent(question):
    plan = ask(f"Which plan is this about? {question}")
    return ask(f"Price of {plan}?\n{search_docs(plan)}\n{search_news(plan)}")


def passes(answer, question):
    return ("$20" if "Pro" in question else "$50") in answer
