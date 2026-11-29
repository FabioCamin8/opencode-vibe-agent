// Proves the artifact directory still holds the tarball that was packed.

import { verifyReleaseArtifact } from "./lib/release-artifact.mjs";

const artifact = await verifyReleaseArtifact(process.argv[2] ?? "package-artifacts");
console.log(
  `release-artifact: ${artifact.filename} verified (${artifact.size} bytes, sha256 ${artifact.sha256}).`,
);
