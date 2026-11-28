// The user boundary (SPEC §5): capped, redacted text.
//
// Child stderr and child error messages are the two places a credential or a
// path can leak into a message the host shows. Both go through `sanitize`.

import { describe, expect, test } from "bun:test"
import { Tail, sanitize } from "../src/redact.ts"

describe("sanitize", () => {
  test("it caps a long message", () => {
    const text = sanitize("ab ".repeat(50), 10)
    expect(text.length).toBe(11)
    expect(text.endsWith("…")).toBe(true)
  })

  test("a zero or negative limit is the default, never unbounded", () => {
    expect(sanitize("y".repeat(5_000), 0).length).toBeLessThan(2_100)
    expect(sanitize("y".repeat(5_000), -1).length).toBeLessThan(2_100)
  })

  test("a named secret is redacted, whatever the name is attached to", () => {
    expect(sanitize("Authorization: bearer abc123")).toBe("Authorization: bearer [redacted]")
    expect(sanitize("MISTRAL_API_KEY=abc123")).toBe("MISTRAL_API_KEY=[redacted]")
    expect(sanitize("password: hunter2")).toBe("password: [redacted]")
    expect(sanitize("MY_CLIENT_SECRET = short")).toBe("MY_CLIENT_SECRET = [redacted]")
  })

  test("a long opaque token is redacted", () => {
    const token = "A".repeat(40)
    expect(sanitize(`key ${token} used`)).toBe("key [redacted] used")
  })

  test("a short word is not a token", () => {
    expect(sanitize("the read_file tool failed")).toBe("the read_file tool failed")
  })

  test("control sequences are stripped", () => {
    expect(sanitize("ok\u0000\u001b\n\r")).toBe("ok\n\r")
  })

  test("an error keeps its message, and an unprintable value does not throw", () => {
    expect(sanitize(new Error("boom"))).toBe("boom")
    const hostile = {
      toString() {
        throw new Error("no")
      },
      get message(): string {
        throw new Error("no")
      },
    }
    expect(sanitize(hostile)).toContain("unprintable")
  })
})

describe("Tail", () => {
  test("it keeps the end of a long stream", () => {
    const tail = new Tail(8)
    tail.push("abcdef")
    tail.push("ghijkl")
    expect(tail.read()).toBe("efghijkl")
    expect(tail.empty).toBe(false)
  })

  test("nothing written reads as empty", () => {
    expect(new Tail().read()).toBe("")
    expect(new Tail().read(10)).toBe("")
    expect(new Tail().empty).toBe(true)
  })

  test("what it returns is sanitised and capped", () => {
    const tail = new Tail()
    tail.push("note: bearer abcdef\n")
    expect(tail.read()).toContain("[redacted]")
    expect(tail.read(4).length).toBe(5)
  })
})
