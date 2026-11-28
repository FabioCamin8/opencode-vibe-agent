// A fixture child that exits when its stdin closes.
//
// The fake-Job-Object teardown cases drive `stop` without a real job, so the
// child has to end on EOF instead of being killed by the kernel.
//
// Usage: bun test/fake/idle.ts <pid-file>
import { writeFileSync } from "node:fs"

const [pidFile] = process.argv.slice(2)
if (pidFile) writeFileSync(pidFile, String(process.pid), "utf8")
process.stdout.write("ready\n")
for await (const _chunk of process.stdin) {
  // Drain until EOF.
}
process.exit(0)
