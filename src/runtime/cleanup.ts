// Failing and cleaning up are two facts, and both are kept (SPEC §3.3, §9.1).
//
// Every launcher closes its child on every exit, and a close that cannot prove the
// tree gone is a failure of the request, not a note. When the request had already
// failed for its own reason, that reason is what the caller needs — its type and
// its message decide the host's behaviour — so the cleanup failure is attached to
// it as the `cause` instead of replacing it. An error that cannot carry a cause
// (frozen or primitive) becomes one member of an `AggregateError`, so the cleanup
// is still recorded rather than dropped.

/** The failure a caller should propagate: the original, with the cleanup attached. */
export function withCleanup(failure: unknown, cleanup: Error): unknown {
  if (failure === undefined) return cleanup
  if (failure instanceof Error && (failure as { cause?: unknown }).cause === undefined) {
    try {
      Object.defineProperty(failure, "cause", { value: cleanup, configurable: true, writable: true })
      return failure
    } catch {
      // A frozen error cannot carry a cause; the aggregate below is the record.
    }
  }
  return new AggregateError([failure, cleanup], "vibe-agent: the request failed and its teardown also failed")
}
