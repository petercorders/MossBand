"""A local stand-in for the model API, for driving a real Codex CLI without a model or an account.
It listens on 127.0.0.1 only.

  python3 scripts/qa/fake_model.py <log file> [port]

It prints its port (0, the default, picks a free one). GET /requests answers how many model
requests it has had, and every request body goes to <log file>.bodies.
The last user text picks the behaviour by the word in it: FAIL (error),
SLOW (answers after 6 s), HANG (no answer), TOOL (runs a command), APPROVE and LONG (ask for an
approval), ASK and LATER (ask a question, the second without stopping). Anything else is answered.
"""
import http.server, json, sys, threading, time

log = open(sys.argv[1], "a", buffering=1)
count = 0
lock = threading.Lock()
question = [{"id": "q1", "header": "Pick", "question": "hunter2 which?",
             "options": [{"label": "One", "description": "a"}, {"label": "Two", "description": "b"}]}]
# "hunter2" marks text that must never show up in Mossband.
asks = {
    "APPROVE": ("exec_command", {"cmd": "touch hunter2-approved"}),
    "LONG": ("exec_command", {"cmd": "sleep 6; touch hunter2-long"}),
    "ASK": ("request_user_input", {"questions": question}),
    "LATER": ("request_user_input_async", {"questions": question}),
}


def call(word, tools):
    namespace = None
    if word == "TOOL":
        names = [tool.get("name") for tool in tools]
        name, args = (("exec_command", {"cmd": "sleep 4; ls"}) if "exec_command" in names
                      else ("shell_command", {"command": "sleep 4; ls"}) if "shell_command" in names
                      else ("shell", {"command": ["bash", "-lc", "sleep 4; ls"]}))
    else:
        name, args = asks[word]
        if name == "exec_command":
            args = {**args, "sandbox_permissions": "require_escalated", "justification": "hunter2 please"}
        else:
            namespace = next((tool["name"] for tool in tools if tool.get("type") == "namespace"
                              and any(inner.get("name") == name for inner in tool.get("tools", []))), None)
    return {"type": "function_call", "name": name, "arguments": json.dumps(args),
            **({"namespace": namespace} if namespace else {})}


class Model(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def send_json(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.send_json(200, {"count": count} if self.path == "/requests" else {"object": "list", "data": [], "models": []})

    def do_POST(self):
        global count
        raw = self.rfile.read(int(self.headers.get("content-length", 0)))
        with lock:
            count += 1
            number = count
        try:
            body = json.loads(raw or b"{}")
        except ValueError:
            # Still a request: it has to show in the count.
            log.write(f"{time.time():.2f} {self.path} UNREADABLE\n")
            return self.send_json(400, {"error": {"message": "unreadable", "type": "invalid_request_error"}})
        with lock, open(sys.argv[1] + ".bodies", "a") as bodies:
            bodies.write(json.dumps({"number": number, "path": self.path, "body": body}) + "\n")
        items = body.get("input", [])
        users = [i for i, item in enumerate(items) if item.get("role") == "user"]
        text = json.dumps(items[users[-1]]["content"]) if users else ""
        tooled = bool(users) and any(item.get("type", "").endswith("_output") for item in items[users[-1] + 1:])
        word = next((word for word in ["FAIL", "SLOW", "TOOL", "HANG", *asks] if word in text), "OTHER")
        log.write(f"{time.time():.2f} {self.path} {word} tooled={tooled}\n")
        if word == "FAIL":
            return self.send_json(400, {"error": {"message": "fake failure", "type": "invalid_request_error"}})
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("connection", "close")
        self.end_headers()
        self.close_connection = True

        def event(kind, **data):
            self.wfile.write(f"event: {kind}\ndata: {json.dumps(dict(type=kind, **data))}\n\n".encode())
            self.wfile.flush()

        try:
            event("response.created", response={"id": f"resp_{number}"})
            if word in ("SLOW", "HANG"):
                time.sleep(6 if word == "SLOW" else 600)
            if (word == "TOOL" or word in asks) and not tooled:
                item = {**call(word, body.get("tools", [])), "id": f"fc_{number}", "call_id": f"call_{number}"}
            else:
                item = {"type": "message", "id": f"m_{number}", "role": "assistant",
                        "content": [{"type": "output_text", "text": "fake answer"}]}
            event("response.output_item.done", output_index=0, item=item)
            event("response.completed", response={"id": f"resp_{number}", "usage": {
                "input_tokens": 1, "input_tokens_details": None, "output_tokens": 1,
                "output_tokens_details": None, "total_tokens": 2}})
        except (BrokenPipeError, ConnectionResetError):
            log.write("  client left\n")


server = http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[2]) if len(sys.argv) > 2 else 0), Model)
print(server.server_address[1], flush=True)
server.serve_forever()
