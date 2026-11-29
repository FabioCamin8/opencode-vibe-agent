// Packs the release tarball exactly once and records its identity.
//
// Every later step verifies this file instead of packing again, so the bytes
// that are smoked, checked and staged are the bytes that were built here.

import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { npmInvocation } from "./lib/npm-cli.mjs";
import {
  parsePackManifest,
  writeReleaseArtifactManifest,
} from "./lib/release-artifact.mjs";

const root = path.resolve(import.meta.dirname, "..");
const artifactDir = path.resolve(root, process.argv[2] ?? "package-artifacts");

const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const expected = `${manifest.name}-${manifest.version}.tgz`;

await rm(artifactDir, { recursive: true, force: true });
await mkdir(artifactDir, { recursive: true });

const npm = npmInvocation();
const result = spawnSync(
  npm.command,
  [...npm.args, "pack", "--json", "--pack-destination", artifactDir],
  {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
    },
  },
);

if (result.error) throw result.error;
if (result.status !== 0) {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.status ?? 1);
}

const packed = parsePackManifest(result.stdout);
if (packed.filename !== expected) {
  throw new Error(`npm pack produced ${packed.filename}, expected ${expected}.`);
}

const recorded = await writeReleaseArtifactManifest(artifactDir, path.join(artifactDir, expected));

console.log(`packed  ${recorded.filename}`);
console.log(`size    ${recorded.size} bytes (${(recorded.size / 1024).toFixed(1)} KiB)`);
console.log(`sha256  ${recorded.sha256}`);
console.log(`files   ${packed.files.length} entries listed by npm pack`);
console.log(`dir     ${artifactDir}`);
