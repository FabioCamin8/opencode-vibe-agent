// Windows Job Object containment for one spawned child tree (SPEC §3.3, §9.8).
//
// A parent-chain enumeration cannot prove that a tree is empty: a grandchild
// whose intermediate parent already exited is invisible, a child spawned after
// the snapshot is missed, and a recorded pid can be reused by an unrelated
// process. Ownership is therefore a Job Object: one per child, created and
// assigned synchronously right after the spawn and before the first stdin byte,
// with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so that even a hard exit of the host
// takes the tree with it.
//
// The handle is created with no `SECURITY_ATTRIBUTES`, so it is not inherited,
// and neither breakaway flag is set, so a member cannot leave the job.
//
// Everything here can fail: `bun:ffi`, `CreateJobObjectW` or the assignment can
// be unavailable, and a parent job can forbid a nested one. `contain` then
// returns `undefined` and the caller refuses to run the child at all. There is
// no second containment path.

/** One job object: the whole tree this child started. */
export interface Job {
  /** Processes currently in the job, or `undefined` when the query failed. */
  active(): number | undefined
  /** `TerminateJobObject`: every member, including detached descendants. */
  terminate(): void
  /** Releases the handle; with kill-on-close this terminates the tree. */
  close(): void
}

/** `JOBOBJECTINFOCLASS` values this module uses. */
const EXTENDED_LIMIT_INFORMATION = 9
const BASIC_ACCOUNTING_INFORMATION = 1
/** `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` size, `LimitFlags` at offset 16. */
const EXTENDED_LIMIT_BYTES = 144
const LIMIT_FLAGS_OFFSET = 16
const LIMIT_KILL_ON_JOB_CLOSE = 0x2000
/** `JOBOBJECT_BASIC_ACCOUNTING_INFORMATION` size, `ActiveProcesses` at 40. */
const BASIC_ACCOUNTING_BYTES = 48
const ACTIVE_PROCESSES_OFFSET = 40
/** Access rights `AssignProcessToJobObject` needs. */
const PROCESS_SET_QUOTA = 0x0100
const PROCESS_TERMINATE = 0x0001

interface Binding {
  readonly CreateJobObjectW: (attributes: null, name: null) => number
  readonly SetInformationJobObject: (job: number, info: number, data: ArrayBuffer, size: number) => number
  readonly AssignProcessToJobObject: (job: number, process: number) => number
  readonly TerminateJobObject: (job: number, code: number) => number
  readonly QueryInformationJobObject: (
    job: number,
    info: number,
    data: ArrayBuffer,
    size: number,
    returned: null,
  ) => number
  readonly OpenProcess: (access: number, inherit: number, pid: number) => number
  readonly CloseHandle: (handle: number) => number
}

let binding: Binding | null | undefined

/** Loads kernel32 once; `null` means the module is not usable here. */
function kernel32(): Binding | null {
  if (binding !== undefined) return binding
  if (process.platform !== "win32") {
    binding = null
    return binding
  }
  try {
    // Resolved lazily so a runtime without `bun:ffi` (or a platform without this
    // DLL) reports "no containment available" instead of failing to import.
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi")
    const library = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
      SetInformationJobObject: {
        args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
      AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      QueryInformationJobObject: {
        args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    })
    binding = library.symbols as unknown as Binding
  } catch {
    binding = null
  }
  return binding
}

/** Whether this build has a usable containment path at all. */
export function available(): boolean {
  if (process.platform !== "win32") return true
  return kernel32() !== null
}

/**
 * Creates a job with `KILL_ON_JOB_CLOSE` and assigns `pid` to it. The returned
 * job has been verified: the assignment only counts when the query reports at
 * least one active process, so a silent failure can never look like ownership.
 */
export function contain(pid: number | undefined): Job | undefined {
  const api = kernel32()
  if (api === null || pid === undefined || pid <= 0) return undefined
  const handle = api.CreateJobObjectW(null, null)
  if (!handle) return undefined
  const limits = new DataView(new ArrayBuffer(EXTENDED_LIMIT_BYTES))
  limits.setUint32(LIMIT_FLAGS_OFFSET, LIMIT_KILL_ON_JOB_CLOSE, true)
  if (!api.SetInformationJobObject(handle, EXTENDED_LIMIT_INFORMATION, limits.buffer, EXTENDED_LIMIT_BYTES)) {
    api.CloseHandle(handle)
    return undefined
  }
  const process = api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid)
  if (!process) {
    api.CloseHandle(handle)
    return undefined
  }
  let assigned = false
  try {
    assigned = api.AssignProcessToJobObject(handle, process) !== 0
  } finally {
    api.CloseHandle(process)
  }
  if (!assigned) {
    api.CloseHandle(handle)
    return undefined
  }
  let closed = false
  const job: Job = {
    active() {
      if (closed) return 0
      const counters = new DataView(new ArrayBuffer(BASIC_ACCOUNTING_BYTES))
      const ok = api.QueryInformationJobObject(
        handle,
        BASIC_ACCOUNTING_INFORMATION,
        counters.buffer,
        BASIC_ACCOUNTING_BYTES,
        null,
      )
      if (!ok) return undefined
      return counters.getUint32(ACTIVE_PROCESSES_OFFSET, true)
    },
    terminate() {
      if (closed) return
      api.TerminateJobObject(handle, 1)
    },
    close() {
      if (closed) return
      closed = true
      api.CloseHandle(handle)
    },
  }
  // The assignment is only ownership when the job really holds the child.
  if ((job.active() ?? 0) < 1) {
    job.close()
    return undefined
  }
  return job
}
