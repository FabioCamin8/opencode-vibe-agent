"""PoC G1 (part 1): vibe-acp under a plugin-owned VIBE_HOME. initialize + session/new,
dump config options; for each model set_config_option(model) and read thinking levels.
No session/prompt => no inference. Usage: python -I probe_home.py <vibe-acp.exe> <home> <cwd> [extra model ids...]"""
import json, os, subprocess, sys, threading, time, queue

exe, home, cwd = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(home, exist_ok=True); os.makedirs(cwd, exist_ok=True)
env = {k: v for k, v in os.environ.items() if not k.upper().startswith("VIBE_")}
env["VIBE_HOME"] = home
p = subprocess.Popen([exe], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                     env=env, cwd=cwd, creationflags=0x08000000)  # CREATE_NO_WINDOW
q = queue.Queue(); notes = []
def rd():
    for raw in p.stdout:
        try: q.put(json.loads(raw))
        except Exception: pass
threading.Thread(target=rd, daemon=True).start()
errs = []
threading.Thread(target=lambda: [errs.append(l.decode(errors="replace")) for l in p.stderr], daemon=True).start()
nid = [0]
def call(method, params, timeout=90):
    nid[0] += 1; i = nid[0]
    p.stdin.write((json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params}) + "\n").encode()); p.stdin.flush()
    end = time.time() + timeout
    while time.time() < end:
        try: m = q.get(timeout=1)
        except queue.Empty: continue
        if m.get("id") == i and "method" not in m: return m
        if "method" in m and "id" in m:  # agent->client request: refuse
            p.stdin.write((json.dumps({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": "not supported"}}) + "\n").encode()); p.stdin.flush()
            notes.append(("request", m["method"]))
        else: notes.append(m.get("params", {}).get("update", {}).get("sessionUpdate") or m.get("method"))
    raise TimeoutError(method)

def opts(resp):
    return {o["id"]: o for o in resp.get("result", {}).get("configOptions", [])}

init = call("initialize", {"protocolVersion": 1, "clientCapabilities": {},
            "clientInfo": {"name": "opencode-vibe-agent-poc", "version": "0.0.0"}})
print("init.agentInfo:", init.get("result", {}).get("agentInfo"))
new = call("session/new", {"cwd": cwd, "mcpServers": []})
if "error" in new: print("session/new ERROR:", new["error"]); sys.exit(2)
sid = new["result"]["sessionId"]; o = opts(new)
print("config ids:", list(o))
models = [x["value"] for x in o["model"]["options"]] + sys.argv[4:]
print("models:", models, "current:", o["model"]["currentValue"])
result = {}
for m in models:
    r = call("session/set_config_option", {"sessionId": sid, "configId": "model", "value": m})
    if "error" in r: result[m] = {"error": r["error"]}; continue
    oo = opts(r); th = oo.get("thinking")
    result[m] = {"thinking": [x["value"] for x in th["options"]] if th else None,
                 "thinkingCurrent": th and th.get("currentValue"),
                 "modelNow": oo["model"]["currentValue"], "advertised": [x["value"] for x in oo["model"]["options"]]}
print(json.dumps(result, indent=1))
call("session/delete", {"sessionId": sid}, timeout=30) if False else None
p.stdin.close(); p.wait(timeout=20)
print("exit:", p.returncode, "notifications:", sorted(set(map(str, notes))))
print("stderr tail:", "".join(errs)[-800:])
