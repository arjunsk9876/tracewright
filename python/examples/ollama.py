# A local model through Ollama that decides by itself which tools to call: free, no account.
#   ollama pull qwen3:4b && pip install openai
#   shorn facts examples/ollama.py
import json
import os

from openai import OpenAI

from shorn import tool, wrap

client = wrap(OpenAI(base_url="http://127.0.0.1:11434/v1", api_key="not needed"))
MODEL = os.environ.get("OLLAMA_MODEL", "qwen3:4b")


@tool
def search_docs(query):
    return "Plans, per month: Starter is $9, Pro is $24.50, Team is $58. Questions about billing go to Priya Shah."


@tool
def search_news(query):
    return "Acme opened an office in Lisbon. The team planted 200 trees."


TOOLS = {"search_docs": (search_docs, "Search the help center: plans, prices, contacts."), "search_news": (search_news, "Search the company blog. No product facts.")}
SCHEMA = {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]}

inputs = ["How much is the Pro plan?", "Who do I ask about billing?"]


def agent(question):
    messages = [{"role": "system", "content": "You answer questions about Acme with the tools. Reply in one short sentence."}, {"role": "user", "content": question}]
    for _ in range(4):
        reply = client.chat.completions.create(
            model=MODEL, messages=messages, max_tokens=800, reasoning_effort="none",
            tools=[{"type": "function", "function": {"name": name, "description": text, "parameters": SCHEMA}} for name, (_, text) in TOOLS.items()],
        ).choices[0].message
        if not reply.tool_calls:
            return reply.content
        messages.append(reply)
        for c in reply.tool_calls:
            messages.append({"role": "tool", "tool_call_id": c.id, "content": TOOLS[c.function.name][0](**json.loads(c.function.arguments))})
    return "I could not find that."


def passes(answer, question):
    return ("24.50" if "Pro" in question else "Priya") in answer
