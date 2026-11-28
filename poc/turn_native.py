"""PoC N1: does vibe-acp route its NATIVE tools (bash/read_file/write_file/edit) to an ACP client that declares
fs + terminal capabilities, and does a native shell call survive > 60 s?
Implements ACP client methods fs/read_text_file, fs/write_text_file, terminal/* (real execution in <cwd>), logs every
call, auto-answers session/request_permission with allow_once. No MCP servers.
Usage: python -I turn_native.py <exe> <home> <cwd> <model> <thinking> <log> <prompt_file> [mode] [cancel_after_s]"""
import json, os, subprocess, sys, threading, time, queue, uuid
exe, home, cwd, model, thinking, log, pf = sys.argv[1:8]
mode = sys.argv[8] if len(sys.argv) > 8 and sys.argv[8] != "-" else None
cancel_after = float(sys.argv[9]) if len(sys.argv) > 9 else None
prompt = open(pf, encoding="utf-8").read()
os.makedirs(home, exist_ok=True); os.makedirs(cwd, exist_ok=True)
env = {k: v for k, v in os.environ.items() if not k.upper().startswith("VIBE_")}; env["VIBE_HOME"] = home
p = subprocess.Popen([exe], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, cwd=cwd, creationflags=0x08000000)
q = queue.Queue(); L = open(log, "w", encoding="utf-8"); T0 = time.time(); lock = threading.Lock()
def w(s):
    with lock: L.write("%8.2f %s" % (time.time() - T0, s)); L.flush()
def send(o): w(">> " + json.dumps(o) + "\n"); p.stdin.write((json.dumps(o) + "\n").encode()); p.stdin.flush()
terms = {}
def term_create(pr):
    tid = "t-" + uuid.uuid4().hex[:8]
    cmd = pr["command"]; args = pr.get("args") or []
    tenv = dict(os.environ); [tenv.__setitem__(e["name"], e["value"]) for e in pr.get("env") or []]
    proc = subprocess.Popen([cmd] + args if args else cmd, shell=not args, cwd=pr.get("cwd") or cwd, env=tenv,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, creationflags=0x08000000)
    t = {"proc": proc, "out": b""}
    def pump():
        for chunk in iter(lambda: proc.stdout.read(1), b""): t["out"] += chunk
    threading.Thread(target=pump, daemon=True).start(); terms[tid] = t
    return {"terminalId": tid}
def term_status(t):
    rc = t["proc"].poll()
    return None if rc is None else {"exitCode": rc, "signal": None}
def handle(m):
    meth, pr = m["method"], m.get("params", {})
    w("CLIENT-CALL %s\n" % meth)
    if meth == "session/request_permission":
        opts = pr.get("options", [])
        oid = next((o["optionId"] for o in opts if o["optionId"] == "allow_once"), opts[0]["optionId"] if opts else None)
        return {"outcome": {"outcome": "selected", "optionId": oid}}
    if meth == "fs/read_text_file":
        with open(pr["path"], encoding="utf-8") as f: return {"content": f.read()}
    if meth == "fs/write_text_file":
        os.makedirs(os.path.dirname(pr["path"]) or ".", exist_ok=True)
        with open(pr["path"], "w", encoding="utf-8") as f: f.write(pr["content"])
        return {}
    if meth == "terminal/create": return term_create(pr)
    t = terms.get(pr.get("terminalId"))
    if meth == "terminal/output":
        return {"output": t["out"].decode(errors="replace"), "truncated": False, "exitStatus": term_status(t)}
    if meth == "terminal/wait_for_exit":
        t["proc"].wait(); return term_status(t)
    if meth == "terminal/kill":
        subprocess.run(["taskkill", "/pid", str(t["proc"].pid), "/T", "/F"], capture_output=True, creationflags=0x08000000); return {}
    if meth == "terminal/release": terms.pop(pr.get("terminalId"), None); return {}
    raise KeyError(meth)
def serve(m):
    try: send({"jsonrpc": "2.0", "id": m["id"], "result": handle(m)})
    except Exception as e: send({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32603, "message": repr(e)}})
def rd():
    for raw in p.stdout:
        w("<< " + raw.decode(errors="replace"))
        try: m = json.loads(raw)
        except Exception: continue
        if "method" in m and "id" in m: threading.Thread(target=serve, args=(m,), daemon=True).start()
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
init = call("initialize", {"protocolVersion": 1,
            "clientCapabilities": {"fs": {"readTextFile": True, "writeTextFile": True}, "terminal": True},
            "clientInfo": {"name": "opencode-vibe-agent-poc", "version": "0.0.0"}})
sid = call("session/new", {"cwd": cwd, "mcpServers": []})["result"]["sessionId"]
call("session/set_config_option", {"sessionId": sid, "configId": "model", "value": model})
call("session/set_config_option", {"sessionId": sid, "configId": "thinking", "value": thinking})
if mode: call("session/set_config_option", {"sessionId": sid, "configId": "mode", "value": mode})
if cancel_after:
    threading.Timer(cancel_after, lambda: send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})).start()
r = call("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": prompt}]})
print("RESULT %.1fs" % (time.time() - T0), json.dumps(r)[:800])
time.sleep(3); p.stdin.close()
try: p.wait(timeout=20)
except Exception: p.kill()
print("exit", p.returncode)
