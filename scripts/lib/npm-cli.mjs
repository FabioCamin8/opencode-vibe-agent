// Running npm from Node without a shell.
//
// On Windows `npm` is an `npm.cmd` shim, and `spawnSync` cannot execute a `.cmd`
// directly (ENOENT). The real CLI is a JavaScript file, so it runs with the
// current Node executable and every argument stays plain argv: no shell, no
// quoting, the same behavior on all three platforms.

import { existsSync } from "node:fs";
import path from "node:path";

const CLI = path.join("node_modules", "npm", "bin", "npm-cli.js");

function isNpmCli(candidate) {
  if (!candidate) return false;
  return path.basename(candidate).toLowerCase() === "npm-cli.js";
}

/**
 * Returns the command and leading args that run npm. Resolution order:
 * `npm_execpath` (set whenever this runs under `npm run`), a CLI beside the
 * running Node, npm's configured global prefix, and npm's default Windows
 * global root.
 */
export function npmInvocation(env = process.env, execPath = process.execPath) {
  const candidates = [env.npm_execpath];

  const beside = path.join(path.dirname(execPath), CLI);
  candidates.push(beside);

  if (env.npm_config_prefix) candidates.push(path.join(env.npm_config_prefix, CLI));
  if (process.platform === "win32" && env.APPDATA) {
    candidates.push(path.join(env.APPDATA, "npm", CLI));
  }

  for (const candidate of candidates) {
    if (isNpmCli(candidate) && existsSync(candidate)) {
      return { command: execPath, args: [candidate] };
    }
  }

  if (process.platform !== "win32") return { command: "npm", args: [] };

  throw new Error(
    "Cannot resolve the npm CLI on Windows: the npm.cmd shim cannot be spawned directly. " +
      "Run this through `npm run`, or make npm-cli.js resolvable via npm_execpath, " +
      "npm_config_prefix or the Node installation.",
  );
}
