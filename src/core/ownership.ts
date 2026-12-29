import { dlopen, FFIType } from "bun:ffi";

export interface GameMutex {
  release(): Promise<void> | void;
}

/** Windows named mutex shared by /start, /setup and smoke game sessions. */
export const GAME_MUTEX_NAME = "Local\\HackingBench.GameRuntime.v2";

interface Kernel32Api {
  CreateJobObjectW(sa: unknown, name: unknown): number | bigint;
  SetInformationJobObject(
    job: number | bigint,
    infoClass: number,
    info: Uint8Array,
    infoLength: number,
  ): boolean;
  AssignProcessToJobObject(
    job: number | bigint,
    processHandle: number | bigint,
  ): boolean;
  OpenProcess(
    access: number,
    inherit: number,
    pid: number,
  ): number | bigint;
  CreateMutexW(
    sa: unknown,
    initialOwner: number,
    name: Uint8Array,
  ): number | bigint;
  WaitForSingleObject(
    handle: number | bigint,
    milliseconds: number,
  ): number;
  ReleaseMutex(handle: number | bigint): boolean;
  CloseHandle(handle: number | bigint): boolean;
}

const win32 = process.platform === "win32";
let kernel32Cache: Kernel32Api | undefined;
let sharedJobHandle: number | bigint | undefined;

function utf16z(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text + "\0", "utf16le"));
}

function kernel32(): Kernel32Api {
  if (kernel32Cache) return kernel32Cache;
  const lib = dlopen("kernel32.dll", {
    CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
    SetInformationJobObject: {
      args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.bool,
    },
    AssignProcessToJobObject: {
      args: [FFIType.u64, FFIType.u64],
      returns: FFIType.bool,
    },
    OpenProcess: {
      args: [FFIType.u32, FFIType.i32, FFIType.u32],
      returns: FFIType.u64,
    },
    CreateMutexW: {
      args: [FFIType.ptr, FFIType.i32, FFIType.ptr],
      returns: FFIType.u64,
    },
    WaitForSingleObject: {
      args: [FFIType.u64, FFIType.u32],
      returns: FFIType.u32,
    },
    ReleaseMutex: { args: [FFIType.u64], returns: FFIType.bool },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.bool },
  });
  kernel32Cache = lib.symbols as unknown as Kernel32Api;
  return kernel32Cache;
}

/**
 * Lazily create one Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
 * Its handle stays open for the workbench process lifetime; Windows closes all
 * handles on process death (crash / process.exit / taskkill) and then kills all
 * assigned child processes in the kernel.
 */
function ensureJobHandle(k: Kernel32Api): number | bigint {
  if (sharedJobHandle) return sharedJobHandle;
  const job = k.CreateJobObjectW(null, null);
  if (!job) throw new Error("CreateJobObjectW failed.");
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (x64): LimitFlags at byte offset 16.
  // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000, info class 9 =
  // JobObjectExtendedLimitInformation.
  const info = new Uint8Array(144);
  new DataView(info.buffer).setUint32(16, 0x2000, true);
  if (!k.SetInformationJobObject(job, 9, info, info.byteLength)) {
    k.CloseHandle(job);
    throw new Error("SetInformationJobObject(KILL_ON_JOB_CLOSE) failed.");
  }
  sharedJobHandle = job;
  return job;
}

/** Assign an owned child PID to the kill-on-close job; never throws. */
export function assignPidToProcessJob(pid: number | undefined): void {
  if (!pid || !win32) return;
  try {
    const k = kernel32();
    const job = ensureJobHandle(k);
    // PROCESS_SET_QUOTA (0x100) | PROCESS_TERMINATE (0x1)
    const proc = k.OpenProcess(0x101, 0, pid);
    if (!proc) return;
    try {
      k.AssignProcessToJobObject(job, proc);
    } finally {
      k.CloseHandle(proc);
    }
  } catch {
    /* Explicit teardown still runs; containment is defense-in-depth. */
  }
}

interface PortableLockState {
  held: boolean;
  waiters: Array<() => void>;
}
const portableLocks = new Map<string, PortableLockState>();

function portableLockState(name: string): PortableLockState {
  let entry = portableLocks.get(name);
  if (!entry) {
    entry = { held: false, waiters: [] };
    portableLocks.set(name, entry);
  }
  return entry;
}

async function acquirePortableMutexBounded(
  name: string,
  timeoutMs: number,
): Promise<{ acquired: boolean; release(): void }> {
  const entry = portableLockState(name);
  // Claim synchronously whenever free: no microtask window can double-grant.
  if (!entry.held) {
    entry.held = true;
    return { acquired: true, release: makePortableRelease(entry) };
  }
  if (timeoutMs <= 0) return { acquired: false, release() {} };

  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { acquired: false, release() {} };
    const { promise, resolve } = Promise.withResolvers<void>();
    entry.waiters.push(resolve);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      promise,
      new Promise<void>((r) => {
        timer = setTimeout(r, remaining);
      }),
    ]);
    clearTimeout(timer);
    const index = entry.waiters.indexOf(resolve);
    if (index >= 0) entry.waiters.splice(index, 1);
    // Re-check entry.held synchronously and claim atomically (single JS turn).
    if (!entry.held) {
      entry.held = true;
      return { acquired: true, release: makePortableRelease(entry) };
    }
  }
  return { acquired: false, release() {} };
}

function makePortableRelease(entry: PortableLockState): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.held = false;
    const next = entry.waiters.shift();
    if (next) next();
  };
}
// End of portable mutex implementation.

async function acquireKernelMutex(
  name: string,
  timeoutMs: number,
): Promise<{ acquired: boolean; release(): void }> {
  if (!win32) return acquirePortableMutexBounded(name, timeoutMs);
  const k = kernel32();
  const handle = k.CreateMutexW(null, 0, utf16z(name));
  if (!handle) throw new Error(`CreateMutexW failed for ${name}.`);
  const deadline = performance.now() + Math.max(0, timeoutMs);
  for (;;) {
    const remaining = Math.max(0, Math.ceil(deadline - performance.now()));
    const rc = k.WaitForSingleObject(
      handle,
      Math.min(remaining, 500),
    );
    // WAIT_OBJECT_0 (0) or WAIT_ABANDONED (0x80): we own the mutex.
    if (rc === 0 || rc === 0x80) {
      let released = false;
      return {
        acquired: true,
        release() {
          if (released) return;
          released = true;
          try {
            k.ReleaseMutex(handle);
          } finally {
            k.CloseHandle(handle);
          }
        },
      };
    }
    if (rc === 0x102 /* WAIT_TIMEOUT */) {
      if (remaining <= 0) {
        k.CloseHandle(handle);
        return { acquired: false, release() {} };
      }
      continue;
    }
    k.CloseHandle(handle);
    throw new Error(`WaitForSingleObject failed (0x${rc.toString(16)}).`);
  }
}

/**
 * Cross-process exclusive lock over the shared runtime/game tree.
 * Held for the whole setup+run lifetime on Windows (kernel-released on death).
 * timeoutMs === 0 means non-blocking try-acquire.
 */
export async function acquireGameMutex(
  options: { timeoutMs?: number; name?: string } = {},
): Promise<GameMutex> {
  const timeoutMs = options.timeoutMs ?? 0;
  const name = options.name ?? GAME_MUTEX_NAME;
  const lock = await acquireKernelMutex(name, timeoutMs);
  if (!lock.acquired) {
    throw new Error(
      "Another HackingBench run or setup is currently holding the game runtime lock.",
    );
  }
  return { release: () => lock.release() };
}
