// The client identity (ARCHITECTURE §3.3): the name and version this plugin announces as
// Vibe's ACP client, which Vibe reports upstream.
//
// It is read from the package manifest, so a release bump is the only edit that moves it.
// A literal kept here once read 0.1.0 while the package shipped 0.2.0.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { CLIENT_INFO, PACKAGE_NAME } from "../src/config.ts"

/** The manifest this package ships as, read independently of the plugin. */
const MANIFEST = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

describe("the client identity", () => {
  test("it reports the version the package ships as", () => {
    expect(MANIFEST.version).toBeString()
    expect(CLIENT_INFO.version).toBe(MANIFEST.version)
  })

  test("it reports the package name rather than a second literal", () => {
    expect(CLIENT_INFO.name).toBe(MANIFEST.name)
    expect(PACKAGE_NAME).toBe(MANIFEST.name)
  })
})
