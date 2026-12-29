import { spawn, type ChildProcess } from "node:child_process";

const terminating = new WeakMap<ChildProcess, Promise<void>>();

export function command(
  exe: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  if (options.signal?.aborted)
    return Promise.reject(new Error(`${exe} aborted (cancelled).`));
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = spawn(exe, args, {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.on("error", () => undefined);
  let out = "";
  let err = "";
  let settled = false;
  const cleanup = () => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  };
  const settleReject = (error: Error) => {
    if (settled) return;
    settled = true;
    cleanup();
    reject(error);
  };
  const settleResolve = (value: string) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve(value);
  };
  const timer = setTimeout(() => {
    void terminate(child);
    settleReject(new Error(`${exe} timed out.`));
  }, options.timeout ?? 120000);
  const onAbort = () => {
    void terminate(child);
    settleReject(new Error(`${exe} aborted (cancelled).`));
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (s) => {
    out = (out + s).slice(-512000);
  });
  child.stderr?.on("data", (s) => {
    err = (err + s).slice(-64000);
  });
  child.on("error", (e) => {
    settleReject(e);
  });
  child.on("close", (code) => {
    if (options.signal?.aborted)
      settleReject(new Error(`${exe} aborted (cancelled).`));
    else if (code !== 0)
      settleReject(new Error(`${exe} exited ${code}: ${err || out}`));
    else settleResolve(out);
  });
  return promise;
}

interface CloseState {
  closed: boolean;
}

function waitForClose(
  child: ChildProcess,
  state: CloseState,
  ms: number,
): Promise<void> {
  if (state.closed) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = () => {
    clearTimeout(timer);
    child.off("close", onClose);
    resolve();
  };
  const onClose = () => done();
  const timer = setTimeout(done, ms);
  child.once("close", onClose);
  if (state.closed) done();
  return promise;
}

export function terminate(child: ChildProcess): Promise<void> {
  const existing = terminating.get(child);
  if (existing) return existing;
  const task = runTerminate(child).catch(() => undefined);
  terminating.set(child, task);
  return task;
}

async function runTerminate(child: ChildProcess): Promise<void> {
  const state: CloseState = { closed: false };
  child.on("error", () => undefined);
  child.once("close", () => {
    state.closed = true;
  });
  if (state.closed) return;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  const firstGrace = alreadyExited ? 400 : process.platform === "win32" ? 5000 : 3000;

  if (!alreadyExited && child.pid) {
    if (process.platform === "win32") {
      // Do not use command() here: its timeout also calls terminate(), which could recurse.
      const killer = Promise.withResolvers<void>();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        killer.resolve();
      };
      let taskkill: ChildProcess | undefined;
      try {
        taskkill = spawn(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true, shell: false, stdio: "ignore" },
        );
      } catch {
        finish();
      }
      const timer = setTimeout(() => {
        try {
          taskkill?.kill();
        } catch {
          // Best effort cleanup.
        }
        finish();
      }, 5000);
      if (taskkill) {
        taskkill.on("error", finish);
        taskkill.on("close", (code) => {
          if (code !== 0) {
            try {
              child.kill();
            } catch {
              // Best effort fallback.
            }
          }
          finish();
        });
      }
      await killer.promise;
    } else {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process may have exited between checks.
      }
    }
  }

  await waitForClose(child, state, firstGrace);
  if (!state.closed) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Best effort fallback.
    }
    await waitForClose(child, state, 2000);
  }
}
