// A fixture child that starts a grandchild and then hangs: the Job Object must
// own the whole tree, not just this process.
//
// Usage: bun test/fake/tree.ts <pid-file> <grandchild-pid-file>
import { writeFileSync } from "node:fs"
import { join } from "node:path"

const [pidFile, grandchildFile] = process.argv.slice(2)
const child = Bun.spawn([process.execPath, join(import.meta.dir, "hang.ts"), grandchildFile ?? ""], {
  stdout: "ignore",
  stderr: "ignore",
  stdin: "ignore",
  // The suite's own environment, so a grandchild that needs a temp directory lands in the
  // run root: `Bun.spawn` otherwise starts it from Bun's startup snapshot.
  env: process.env,
})
writeFileSync(pidFile ?? "", String(process.pid), "utf8")
void child
process.stdout.write("ready\n")
setInterval(() => {}, 1_000)
