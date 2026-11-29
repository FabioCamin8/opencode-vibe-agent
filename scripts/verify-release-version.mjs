// Everything about the release that must be true before anything is packed.
//
// Set RELEASE_TAG when the release tag exists: `v<version>` must match the
// manifest version, so a tag and a package version can never disagree.

import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

check(manifest.name === "opencode-vibe-agent", `package name must be opencode-vibe-agent, found ${manifest.name}.`);
check(
  typeof manifest.version === "string" && /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(manifest.version),
  `version must be a plain semver, found ${JSON.stringify(manifest.version)}.`,
);
check(manifest.private !== true, "the package must not be private: remove `private` before releasing.");
check(manifest.license === "MIT", `license must be MIT, found ${JSON.stringify(manifest.license)}.`);
check(
  manifest.publishConfig?.access === "public",
  "publishConfig.access must be public.",
);

const entry = manifest.exports?.["."];
check(
  typeof entry === "string" && entry.startsWith("./src/") && entry.endsWith(".ts"),
  `exports["."] must be a TypeScript source under ./src/, found ${JSON.stringify(entry)}.`,
);

const required = ["@agentclientprotocol/sdk", "@opencode/plugin", "effect"];
for (const dependency of required) {
  check(
    typeof manifest.dependencies?.[dependency] === "string",
    `${dependency} must be a runtime dependency.`,
  );
}
check(
  manifest.dependencies?.["@ai-sdk/provider"] === undefined,
  "@ai-sdk/provider is imported as types only: it belongs in devDependencies.",
);

check(Array.isArray(manifest.files), "files must be an allowlist array.");

const releaseTag = process.env.RELEASE_TAG;
if (releaseTag) {
  check(
    releaseTag === `v${manifest.version}`,
    `release tag ${releaseTag} does not match package version ${manifest.version} (expected v${manifest.version}).`,
  );
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`release-version: ${failure}`);
  process.exit(1);
}

console.log(
  `release-version: ${manifest.name}@${manifest.version} is releasable` +
    `${releaseTag ? ` as ${releaseTag}` : ""}.`,
);
