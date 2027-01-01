"""Recording the model calls of a client, where it sends them: as HTTP requests."""
import codecs
import functools
import json
import re
import sys

from .engine import MAX_FIELD, Step, here
from .plain import dumps

# By how the path ends. `named` and `last` say how its streams are written: with a line for the type of each event, and with a closing line.
APIS = [
    (re.compile(r"/messages$"), {"name": "messages.create", "named": True, "last": None}),
    (re.compile(r"/chat/completions$"), {"name": "chat.completions.create", "named": False, "last": "[DONE]"}),
    (re.compile(r"/responses$"), {"name": "responses.create", "named": True, "last": None}),
]
MODEL_CALLS = {api["name"] for _, api in APIS}
LAST_EVENTS = {"message_stop", "response.completed", "response.incomplete", "response.failed"}


class ModelError(Exception):
    """What the recording says about a call that the API refused. Your code gets the client's own error."""


def wrap(client):
    """
    The same client, with its model calls recorded:
        client = wrap(Anthropic())
    Takes the clients of the anthropic and openai packages, sync or async, or the httpx client of another library.
    """
    http = client if _library(client) else getattr(client, "_client", None)
    lib = _library(http)
    if not lib:
        raise TypeError(f"wrap() takes a client of the anthropic or openai package, not {type(client).__name__}")
    if getattr(http, "_tracewright", False):
        return client
    sync, asynchronous = _transports(lib)
    if isinstance(http, lib.AsyncClient):
        recording = lib.AsyncClient(transport=asynchronous(http), timeout=http.timeout)
    else:
        recording = lib.Client(transport=sync(http), timeout=http.timeout)
    recording._tracewright = True
    return recording if http is client else client.with_options(http_client=recording)


def _library(http):
    """The module an HTTP client comes from: httpx, or httpx2 in newer SDKs."""
    for cls in type(http).__mro__:
        root = cls.__module__.partition(".")[0]
        if root in ("httpx", "httpx2") and cls.__name__ in ("Client", "AsyncClient"):
            return sys.modules[root]
    return None


def _billing(request):
    """An API key is billed per token. Only its public prefix is looked at, and it is never stored."""
    if request.url.host not in ("api.anthropic.com", "api.openai.com"):
        return None
    secret = request.headers.get("x-api-key") or request.headers.get("authorization", "").removeprefix("Bearer ")
    return "api" if re.match(r"sk-(ant-api|proj-|svcacct-)", secret) else None


def _text_of(event):
    if event.get("type") == "content_block_delta":
        delta = event.get("delta") or {}
        return delta.get("text") or delta.get("partial_json") or ""
    if event.get("type") == "response.output_text.delta":
        return event.get("delta") or ""
    delta = ((event.get("choices") or [{}])[0] or {}).get("delta") or {}
    return (delta.get("content") or "") + "".join((t.get("function") or {}).get("arguments") or "" for t in delta.get("tool_calls") or [])


class Listener:
    """Reads along with a stream of events, and records it when it ends."""

    def __init__(self, step):
        self.step = step
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.rest, self.text, self.usage = "", "", None
        self.chunks, self.size = [], 0
        self.complete = self.closed = False
        self.error = None
        step.run.open.add(self.end)

    def hear(self, data):
        self.rest += self.decoder.decode(data)
        *parts, self.rest = re.split(r"\r?\n\r?\n", self.rest)
        for part in parts:
            text = "\n".join(line[5:].lstrip() for line in re.split(r"\r?\n", part) if line.startswith("data:"))
            if text == "[DONE]":
                self.complete = True
            elif text:
                try:
                    self.add(json.loads(text))
                except ValueError:
                    self.error = ModelError("the stream was not JSON")

    def add(self, event):
        if event.get("type") == "error" or event.get("error"):
            detail = event.get("error")
            self.error = ModelError((detail.get("message") if isinstance(detail, dict) else None) or event.get("message") or "the stream failed")
            return
        self.complete = self.complete or event.get("type") in LAST_EVENTS
        self.size += len(dumps(event))
        if self.size <= MAX_FIELD:
            self.chunks.append(event)
        self.text += _text_of(event)
        # Anthropic splits usage over two events.
        usage = event.get("usage") or (event.get("message") or {}).get("usage") or (event.get("response") or {}).get("usage")
        if usage:
            self.usage = {**(self.usage or {}), **{k: v for k, v in usage.items() if v is not None}}

    def end(self, err=None, whole=False):
        if self.closed:
            return
        self.closed = True
        self.step.run.open.discard(self.end)
        if err or self.error:
            return self.step.fail(err or self.error)
        self.step.done(
            {"text": self.text}, usage=self.usage, stream=True, partial=not (whole or self.complete),
            chunks=self.chunks if self.size <= MAX_FIELD else {"__truncated": True, "length": self.size},
        )


def _written(chunks, api):
    """Recorded events as the bytes of a stream."""
    for event in chunks:
        name = f"event: {event['type']}\n" if api["named"] and event.get("type") else ""
        yield f"{name}data: {dumps(event)}\n\n".encode()
    if api["last"]:
        yield f"data: {api['last']}\n\n".encode()


@functools.lru_cache
def _transports(lib):
    class Call:
        """One request, when it is a model call inside a run. `step` is None when it is not."""

        def __init__(self, request):
            self.request, self.step, self.body = request, None, None
            place = here()
            self.api = next((api for path, api in APIS if path.search(request.url.path)), None)
            if not self.api or request.method != "POST" or not place or place.kind == "llm":
                return
            try:
                self.body = json.loads(request.content)
            except ValueError:
                return
            if isinstance(self.body, dict):
                self.step = Step("llm", self.api["name"], [self.body], model=self.body.get("model"), billing=_billing(request))

        def to_send(self):
            if not self.step or not self.step.model:
                return self.request
            r = self.request
            headers = [(k, v) for k, v in r.headers.raw if k.lower() != b"content-length"]
            return lib.Request(r.method, r.url, headers=headers, content=dumps({**self.body, "model": self.step.model}).encode(), extensions=r.extensions)

        def served(self):
            s = self.step.recorded
            if s.get("stream"):
                return lib.Response(200, headers={"content-type": "text/event-stream"}, stream=Bytes(list(_written(s.get("chunks") or [], self.api))))
            return lib.Response(200, headers={"content-type": "application/json"}, content=dumps(s.get("output")).encode())

        def received(self, response):
            """A response that was read in full."""
            content = response.content
            try:
                data = json.loads(content)
            except ValueError:
                data = None
            if response.status_code >= 400:
                error = data.get("error") if isinstance(data, dict) else None
                message = error.get("message") if isinstance(error, dict) else None
                self.step.fail(ModelError(f"{response.status_code} {message or response.reason_phrase}"))
            elif isinstance(data, dict):
                self.step.done(data, usage=data.get("usage"))
            else:
                self.step.fail(ModelError("the reply was not JSON"))
            return lib.Response(response.status_code, headers=decoded(response), content=content)

        def streams(self, response):
            return self.body.get("stream") and response.status_code < 400

    def decoded(response):
        return [(k, v) for k, v in response.headers.raw if k.lower() not in (b"content-encoding", b"content-length", b"transfer-encoding")]

    def untouched(response):
        return lib.Response(response.status_code, headers=response.headers, stream=response.stream, extensions=response.extensions)

    class Bytes(lib.SyncByteStream, lib.AsyncByteStream):
        def __init__(self, parts):
            self.parts = parts

        def __iter__(self):
            yield from self.parts

        async def __aiter__(self):
            for part in self.parts:
                yield part

        def close(self):
            pass

        async def aclose(self):
            pass

    class Heard(lib.SyncByteStream, lib.AsyncByteStream):
        """A live stream, passed on as it comes."""

        def __init__(self, response, step):
            self.response, self.listener = response, Listener(step)

        def __iter__(self):
            try:
                for data in self.response.iter_bytes():
                    self.listener.hear(data)
                    yield data
            except Exception as err:
                self.listener.end(err)
                raise
            self.listener.end(whole=True)

        async def __aiter__(self):
            try:
                async for data in self.response.aiter_bytes():
                    self.listener.hear(data)
                    yield data
            except Exception as err:
                self.listener.end(err)
                raise
            self.listener.end(whole=True)

        def close(self):
            self.listener.end()
            self.response.close()

        async def aclose(self):
            self.listener.end()
            await self.response.aclose()

    class Sync(lib.BaseTransport):
        def __init__(self, http):
            self.http = http

        def handle_request(self, request):
            request.read()
            call = Call(request)
            if call.step and call.step.recorded is not None:
                return call.served()
            try:
                response = self.http.send(call.to_send(), stream=True)
                if not call.step:
                    return untouched(response)
                if call.streams(response):
                    return lib.Response(response.status_code, headers=decoded(response), stream=Heard(response, call.step))
                response.read()
            except BaseException as err:
                if call.step:
                    call.step.fail(err)
                raise
            return call.received(response)

        def close(self):
            self.http.close()

    class Async(lib.AsyncBaseTransport):
        def __init__(self, http):
            self.http = http

        async def handle_async_request(self, request):
            await request.aread()
            call = Call(request)
            if call.step and call.step.recorded is not None:
                return call.served()
            try:
                response = await self.http.send(call.to_send(), stream=True)
                if not call.step:
                    return untouched(response)
                if call.streams(response):
                    return lib.Response(response.status_code, headers=decoded(response), stream=Heard(response, call.step))
                await response.aread()
            except BaseException as err:
                if call.step:
                    call.step.fail(err)
                raise
            return call.received(response)

        async def aclose(self):
            await self.http.aclose()

    return Sync, Async
