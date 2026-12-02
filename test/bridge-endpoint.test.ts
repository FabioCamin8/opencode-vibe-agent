// Where the bridge's endpoint lives (ARCHITECTURE §4.6). A unix socket path is capped by
// `sun_path`: 104 bytes including its NUL on macOS, which is shorter than Linux's 108 and
// is what a path has to fit. macOS also puts `os.tmpdir()` under `/var/folders/…/T` (48
// bytes), so a deep temp directory plus a generated name can exceed the cap — and a
// runtime that silently truncates such a path leaves a bridge nothing can connect to.
//
// The rule is pure, so the arithmetic is pinned here rather than inferred from a listener
// that may or may not have bound: the generated name stays short, the platform's own temp
// directory is used whenever the result fits, and `/tmp` with a private directory is the
// fallback. The bytes are what counts, not the characters.

import { describe, expect, test } from "bun:test"
import { bridgeEndpoint, SOCKET_PATH_MAX } from "../src/acp/bridge.ts"

/** The longest temp directory this ever runs under: macOS's own, 48 characters. */
const MACOS_TEMP = `/var/folders/2b/${"x".repeat(30)}/T`
/** The shape of the generated name: 8 random bytes as hex. */
const NAME = "0123456789abcdef"

describe("the bridge endpoint", () => {
  test("on Windows it is a named pipe, which has no path limit", () => {
    expect(bridgeEndpoint("win32", "C:/tmp", NAME)).toEqual({
      path: `\\\\.\\pipe\\vibe-agent-bridge-${NAME}`,
    })
  })

  test("on macOS the platform's own temp directory fits", () => {
    const endpoint = bridgeEndpoint("darwin", MACOS_TEMP, NAME)
    expect(endpoint.directory).toBeUndefined()
    expect(endpoint.path).toBe(`${MACOS_TEMP}/vibe-agent-bridge-${NAME}.sock`)
    // With room to spare, so a generated name that grows cannot quietly pass the cap.
    expect(Buffer.byteLength(endpoint.path)).toBeLessThanOrEqual(SOCKET_PATH_MAX - 8)
  })

  test("a temp directory too deep for sun_path falls back to a private directory under /tmp", () => {
    const deep = `/${"x".repeat(90)}`
    const endpoint = bridgeEndpoint("linux", deep, NAME)
    expect(endpoint.path).toBe(`/tmp/vibe-agent-${NAME}/s.sock`)
    expect(endpoint.directory).toBe(`/tmp/vibe-agent-${NAME}`)
    expect(Buffer.byteLength(endpoint.path)).toBeLessThanOrEqual(SOCKET_PATH_MAX)
    // The old shape is what this replaces: the same name under the same temp directory
    // measured 108 bytes on macOS's own temp, over the cap that macOS enforces.
    expect(Buffer.byteLength(`${MACOS_TEMP}/vibe-agent-bridge-${"0".repeat(32)}.sock`)).toBeGreaterThan(SOCKET_PATH_MAX)
  })

  test("the cap is bytes, not characters: a non-ASCII temp directory counts its encoded length", () => {
    // 40 `é` are 80 bytes: the path fits by character count and not by the measure the
    // kernel uses.
    const accented = `/${"é".repeat(40)}`
    const nested = `${accented}/vibe-agent-bridge-${NAME}.sock`
    expect(nested.length).toBeLessThanOrEqual(SOCKET_PATH_MAX)
    expect(Buffer.byteLength(nested)).toBeGreaterThan(SOCKET_PATH_MAX)
    const endpoint = bridgeEndpoint("linux", accented, NAME)
    expect(endpoint.path).toBe(`/tmp/vibe-agent-${NAME}/s.sock`)
  })

  test("a trailing slash on the temp directory does not double the separator", () => {
    expect(bridgeEndpoint("linux", "/tmp/", NAME).path).toBe(`/tmp/vibe-agent-bridge-${NAME}.sock`)
  })
})
