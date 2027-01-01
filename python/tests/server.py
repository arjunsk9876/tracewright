"""A local stand-in for the Anthropic and OpenAI APIs. The model asks for look_up, then repeats the price it found."""
import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Server:
    def __init__(self):
        self.requests, self.fail_next = [], 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def reply(self, status, content, kind="application/json"):
                self.send_response(status)
                self.send_header("content-type", kind)
                self.send_header("content-length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                path = self.path.partition("?")[0]
                outer.requests.append({"path": path, "body": body})
                if outer.fail_next:
                    outer.fail_next -= 1
                    return self.reply(529, b'{"type":"error","error":{"type":"overloaded_error","message":"busy"}}')
                if body.get("model") == "bad":
                    return self.reply(404, b'{"type":"error","error":{"type":"not_found_error","message":"no such model"}}')
                text = json.dumps(body.get("messages", body.get("input")))
                price = re.search(r"\$\d+", text)
                say = f"It is {price[0]}." if price else None if body.get("tools") else "I do not know."
                make = {"/v1/messages": anthropic, "/v1/chat/completions": chat, "/v1/responses": responses}[path]
                message, events = make(say, body["model"])
                if not body.get("stream"):
                    return self.reply(200, json.dumps(message).encode())
                named = path != "/v1/chat/completions"
                lines = [(f"event: {e['type']}\n" if named else "") + f"data: {json.dumps(e, ensure_ascii=False)}\n\n" for e in events]
                self.reply(200, ("".join(lines) + ("" if named else "data: [DONE]\n\n")).encode(), "text/event-stream")

        self.http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.http.server_port}"
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def close(self):
        self.http.shutdown()
        self.http.server_close()


def anthropic(say, model):
    block = {"type": "text", "text": say} if say else {"type": "tool_use", "id": "toolu_1", "name": "look_up", "input": {"q": "Pro"}}
    stop = "end_turn" if say else "tool_use"
    head = {"id": "msg_1", "type": "message", "role": "assistant", "model": model, "stop_sequence": None}
    usage = {"input_tokens": 50, "output_tokens": 9, "cache_read_input_tokens": 40}
    delta = {"type": "text_delta", "text": say} if say else {"type": "input_json_delta", "partial_json": '{"q":"Pro"}'}
    return {**head, "content": [block], "stop_reason": stop, "usage": usage}, [
        {"type": "message_start", "message": {**head, "content": [], "stop_reason": None, "usage": {**usage, "output_tokens": 1}}},
        {"type": "content_block_start", "index": 0, "content_block": {**block, **({"text": ""} if say else {"input": {}})}},
        {"type": "content_block_delta", "index": 0, "delta": delta},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 9}},
        {"type": "message_stop"},
    ]


def chat(say, model):
    call = {"id": "call_1", "type": "function", "function": {"name": "look_up", "arguments": '{"q":"Pro"}'}}
    message = {"role": "assistant", "content": say, **({} if say else {"tool_calls": [call]})}
    stop = "stop" if say else "tool_calls"
    head = {"id": "c1", "created": 1, "model": model}
    usage = {"prompt_tokens": 90, "completion_tokens": 9, "total_tokens": 99, "prompt_tokens_details": {"cached_tokens": 40}}
    delta = {"role": "assistant", "content": say, **({} if say else {"tool_calls": [{"index": 0, **call}]})}
    chunk = {**head, "object": "chat.completion.chunk"}
    return {**head, "object": "chat.completion", "choices": [{"index": 0, "message": message, "finish_reason": stop}], "usage": usage}, [
        {**chunk, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
        {**chunk, "choices": [{"index": 0, "delta": {}, "finish_reason": stop}], "usage": usage},
    ]


def responses(say, model):
    item = ({"type": "message", "id": "m1", "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": say, "annotations": []}]} if say
            else {"type": "function_call", "id": "f1", "call_id": "call_1", "name": "look_up", "arguments": '{"q":"Pro"}', "status": "completed"})
    usage = {"input_tokens": 90, "output_tokens": 9, "total_tokens": 99, "input_tokens_details": {"cached_tokens": 40}, "output_tokens_details": {"reasoning_tokens": 0}}
    whole = {"id": "r1", "object": "response", "created_at": 1, "status": "completed", "model": model, "output": [item], "parallel_tool_calls": True,
             "tool_choice": "auto", "tools": [], "usage": usage}
    events = [{"type": "response.created", "response": {**whole, "status": "in_progress", "output": [], "usage": None}}]
    if say:
        events += [{"type": "response.output_item.added", "output_index": 0, "item": {**item, "content": []}},
                   {"type": "response.content_part.added", "item_id": "m1", "output_index": 0, "content_index": 0, "part": {"type": "output_text", "text": "", "annotations": []}},
                   {"type": "response.output_text.delta", "item_id": "m1", "output_index": 0, "content_index": 0, "delta": say, "logprobs": []}]
    else:
        events += [{"type": "response.output_item.added", "output_index": 0, "item": {**item, "arguments": ""}},
                   {"type": "response.function_call_arguments.delta", "item_id": "f1", "output_index": 0, "delta": '{"q":"Pro"}'}]
    events += [{"type": "response.output_item.done", "output_index": 0, "item": item}, {"type": "response.completed", "response": whole}]
    return whole, [{**e, "sequence_number": i} for i, e in enumerate(events)]
