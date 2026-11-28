"""PoC G1/G2: one minimal inference turn under a plugin-owned VIBE_HOME; logs every message.
Usage: python -I turn.py <vibe-acp.exe> <home> <cwd> <model> <thinking> <logfile>"""
import json, os, subprocess, sys, threading, time, queue
exe, home, cwd, model, thinking, log = sys.argv[1:7]
os.makedirs(home, exist_ok=True); os.makedirs(cwd, exist_ok=True)
env = {k: v for k, v in os.environ.items() if not k.upper().startswith("VIBE_")}; env["VIBE_HOME"] = home
p = subprocess.Popen([exe], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, cwd=cwd, creationflags=0x08000000)
q = queue.Queue(); L = open(log, "w", encoding="utf-8")
def rd():
    for raw in p.stdout:
        L.write("<< " + raw.decode(errors="replace")); L.flush()
        try: q.put(json.loads(raw))
        except Exception: pass
threading.Thread(target=rd, daemon=True).start()
threading.Thread(target=lambda: [L.write("ERR " + l.decode(errors="replace")) for l in p.stderr], daemon=True).start()
nid = [0]
def send(o):
    s = json.dumps(o); L.write(">> " + s + "\n"); L.flush(); p.stdin.write((s + "\n").encode()); p.stdin.flush()
def call(method, params, timeout=180):
    nid[0] += 1; i = nid[0]; send({"jsonrpc": "2.0", "id": i, "method": method, "params": params}); end = time.time() + timeout
    while time.time() < end:
        try: m = q.get(timeout=1)
        except queue.Empty: continue
        if m.get("id") == i and "method" not in m: return m
        if "method" in m and "id" in m: send({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": "not supported by poc"}})
    raise TimeoutError(method)
call("initialize", {"protocolVersion": 1, "clientCapabilities": {}, "clientInfo": {"name": "opencode-vibe-agent-poc", "version": "0.0.0"}})
sid = call("session/new", {"cwd": cwd, "mcpServers": []})["result"]["sessionId"]
print("model:", call("session/set_config_option", {"sessionId": sid, "configId": "model", "value": model}).get("error", "ok"))
print("thinking:", call("session/set_config_option", {"sessionId": sid, "configId": "thinking", "value": thinking}).get("error", "ok"))
t0 = time.time()
r = call("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "Reply with exactly the two letters OK and nothing else. Do not use any tools."}]})
print("prompt result (%.1fs):" % (time.time() - t0), json.dumps(r)[:1500])
time.sleep(2)
p.stdin.close(); p.wait(timeout=20); print("exit", p.returncode)
