// A fixture child that hangs and ignores stdin, so only a kill ends it.
//
// Usage: bun test/fake/hang.ts <pid-file>
import { writeFileSync } from "node:fs"

const [pidFile] = process.argv.slice(2)
if (pidFile) writeFileSync(pidFile, String(process.pid), "utf8")
process.stdout.write("ready\n")
setInterval(() => {}, 1_000)
