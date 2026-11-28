"""PoC G3/G4: one turn with a host MCP server (streamable-http). Answers session/request_permission
with allow_once (logged), timestamps everything. Optional cancel after N seconds.
Usage: python -I turn_mcp.py <exe> <home> <cwd> <model> <thinking> <log> <mcp_url> <prompt_file> [cancel_after_s]"""
import json, os, subprocess, sys, threading, time, queue
exe, home, cwd, model, thinking, log, url, pf = sys.argv[1:9]
cancel_after = float(sys.argv[9]) if len(sys.argv) > 9 else None
prompt = open(pf, encoding="utf-8").read()
os.makedirs(home, exist_ok=True); os.makedirs(cwd, exist_ok=True)
env = {k: v for k, v in os.environ.items() if not k.upper().startswith("VIBE_")}; env["VIBE_HOME"] = home
p = subprocess.Popen([exe], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, cwd=cwd, creationflags=0x08000000)
q = queue.Queue(); L = open(log, "w", encoding="utf-8"); T0 = time.time(); lock = threading.Lock()
def w(s):
    with lock: L.write("%8.2f %s" % (time.time() - T0, s)); L.flush()
def send(o): w(">> " + json.dumps(o) + "\n"); p.stdin.write((json.dumps(o) + "\n").encode()); p.stdin.flush()
def rd():
    for raw in p.stdout:
        w("<< " + raw.decode(errors="replace"))
        try: m = json.loads(raw)
        except Exception: continue
        if "method" in m and "id" in m:
            if m["method"] == "session/request_permission":
                opts = m["params"].get("options", [])
                oid = next((o["optionId"] for o in opts if o["optionId"] == "allow_once"), opts[0]["optionId"] if opts else None)
                send({"jsonrpc": "2.0", "id": m["id"], "result": {"outcome": {"outcome": "selected", "optionId": oid}}})
            else: send({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": "not supported"}})
        else: q.put(m)
threading.Thread(target=rd, daemon=True).start()
threading.Thread(target=lambda: [w("ERR " + l.decode(errors="replace")) for l in p.stderr], daemon=True).start()
nid = [0]
def call(method, params, timeout=1200):
    nid[0] += 1; i = nid[0]; send({"jsonrpc": "2.0", "id": i, "method": method, "params": params}); end = time.time() + timeout
    while time.time() < end:
        try: m = q.get(timeout=1)
        except queue.Empty: continue
        if m.get("id") == i: return m
    raise TimeoutError(method)
call("initialize", {"protocolVersion": 1, "clientCapabilities": {}, "clientInfo": {"name": "opencode-vibe-agent-poc", "version": "0.0.0"}})
sid = call("session/new", {"cwd": cwd, "mcpServers": [{"type": "http", "name": "opencode", "url": url, "headers": []}]})["result"]["sessionId"]
call("session/set_config_option", {"sessionId": sid, "configId": "model", "value": model})
call("session/set_config_option", {"sessionId": sid, "configId": "thinking", "value": thinking})
if cancel_after:
    threading.Timer(cancel_after, lambda: send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})).start()
r = call("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": prompt}]})
print("RESULT %.1fs" % (time.time() - T0), json.dumps(r)[:800])
time.sleep(3); p.stdin.close()
try: p.wait(timeout=20)
except Exception: p.kill()
print("exit", p.returncode)
