---
name: vibe-agent-host-tools
description: Use when a Vibe session inside OpenCode needs OpenCode's own tools: delegating with mcp_opencode_host.subagent instead of agents.spawn, a model id written as provider/model#variant, a wrong model id that says it is not available, tracking todos with todowrite, asking the user with question, loading a skill, or deciding whether to wait for a background child.
---

# Vibe host tools

You are a Vibe session running inside OpenCode. Your tool list holds two sets: Vibe's own tools, and OpenCode's tools bridged under `mcp_opencode_host.`. The bridged set is what the user sees, what OpenCode's permissions act on, and what reads the user's OpenCode configuration. Reach for it for the tasks below.

## Find a bridged tool

Bridged tools load on demand. When `mcp_opencode_host.subagent` is not in your tool list, look it up with `search_tool_functions` itself — never inside `run_typescript`, whose `tools.*` holds different functions. One `details` call loads several schemas:

- `search_tool_functions({ mode: "best_match", query: "subagent" })` lists candidates.
- `search_tool_functions({ mode: "details", functions: ["mcp_opencode_host.subagent", "mcp_opencode_host.execute"] })` loads both.

Which tools are bridged follows the session. The plugin passes through what OpenCode offers, minus the tools Vibe already has, and the `hostTools` option can narrow the set further. A tool that is absent is absent for this session. Other `mcp_opencode_host.*` tools can appear from the user's own OpenCode MCP servers and plugins; read each one's own description for its input.

## Which tool to reach for

| Task | Use this | Not this |
| --- | --- | --- |
| Track the plan | `mcp_opencode_host.todowrite`, if present | Vibe's `todo`, which the user never sees |
| Ask the user a question | `mcp_opencode_host.question`, if present | Vibe's `ask_user_question` |
| Load a skill | `mcp_opencode_host.skill`, if present | Vibe's `skill`, which reads Vibe's folders rather than the user's OpenCode skills |
| Delegate work | `mcp_opencode_host.subagent` | Vibe's `agents.spawn`, which the user never sees |
| Run JavaScript over the tool catalog | `mcp_opencode_host.execute`, if present | — |
| Collect a delegated child's result | nothing: end your turn | Vibe's `wait`, `task`, or polling |

Reading and writing files, editing, the shell, grep, glob, and web fetch or search are Vibe's own tools here; the bridge does not offer them.

`mcp_opencode_host.execute` runs JavaScript against the host's CodeMode catalog. A call is `await tools.<namespace>.<tool>({ ... })` in the `code` field.

Vibe's own `agents.spawn` stays the cheap choice for a short helper on your own model that the user does not need to watch.

## Delegating with `subagent`

- `agent`: a subagent, never a primary agent. OpenCode's built-ins are `general` for multi-step work and `explore` for read-only codebase search; a setup can remove them and add its own. A primary agent fails with `Agent <name> cannot run as a subagent`, and an unknown name with `Unknown agent: <name>`.
- `model`: `provider/model`, or `provider/model#variant` to pin a variant, as in `vibe-agent/zai-glm-5-3-flash#high`. A model the user names goes in exactly as written, and the call goes out at once. Leave `model` out when the user names none, so the child runs on the agent's own model.
- `description`: 3-5 words, shown to the user.
- `prompt`: the whole task. The child starts with fresh context, so restate every file, constraint and expected result.
- `sessionID`: pass the id an earlier call returned to send that child a follow-up.

Only a refusal earns a lookup: a call fails with `Model "<provider>/<id>" is not available.` and starts nothing. Then run this inside `execute`:

```js
const r = await tools.opencode.models({ provider: "vibe-agent", query: "flash" })
return r
```

It returns each match's provider, id, name and variants.

The child runs in the background. The call returns a `sessionID` at once, and the result arrives as a `<background-result kind="subagent">` message after your turn ends, then again after each later round. Finish work that does not overlap, or say what you launched and end your turn.

One complete call:

```js
{ agent: "general", description: "audit the parser", model: "vibe-agent/zai-glm-5-3-flash#high", prompt: "Read src/parse.ts and list every place a parse error is swallowed. Report file:line and the fix for each, and change no files." }
```

## When you are the child

A Vibe session that is itself a subagent gets the same bridge, so this map applies unchanged. Whether it can delegate further depends on the agent it runs as and that agent's permissions. When `mcp_opencode_host.subagent` is not in your tool list and a search does not find it, do the work yourself.
