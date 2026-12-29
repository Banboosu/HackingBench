import { EventEmitter } from "node:events";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { JsonLines } from "../core/jsonl.js";
import { terminate } from "../core/process.js";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

export class PiRpc extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, Pending>();
  private sequence = 0;
  private closed = false;
  private stopping?: Promise<void>;

  get pid(): number | undefined {
    return this.child?.pid;
  }

  start(
    executable: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ): void {
    if (this.child || this.closed)
      throw new Error("Pi process already started or stopped.");
    const child = spawn(executable, args, {
      ...options,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    // A late EPIPE on stdin.end() or write must never crash the host process.
    child.stdin.on("error", () => undefined);
    const parser = new JsonLines((record) => {
      try {
        if (record && typeof record === "object" && record.type === "response") {
          const p = typeof record.id === "string" ? this.pending.get(record.id) : undefined;
          if (!p) return;
          this.settle(p, record.id);
          if (!record.success)
            p.reject(new Error(String(record.error ?? `RPC ${record.command} failed.`)));
          else p.resolve(record.data);
        } else {
          this.emit("record", record);
        }
      } catch (listenerError) {
        queueMicrotask(() => {
          try {
            this.emit("listener_error", listenerError);
          } catch {
            // Listener failures never corrupt JSON framing or kill pi.
          }
        });
      }
    });
    child.stdout.on("data", (b) => {
      try {
        parser.push(b);
      } catch (e) {
        this.fail(e as Error);
        void this.stop();
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text) => this.emit("diagnostic", text));
    child.on("error", (e) => this.fail(e));
    child.on("close", (code, signal) => {
      const error = new Error(`Pi exited (code=${code}, signal=${signal}).`);
      for (const [id, p] of [...this.pending]) {
        this.settle(p, id);
        p.reject(error);
      }
      if (!this.closed) this.emit("fault", error);
    });
  }

  private settle(p: Pending, id: string): void {
    clearTimeout(p.timer);
    p.cleanup();
    this.pending.delete(id);
  }

  private fail(error: Error): void {
    for (const [id, p] of [...this.pending]) {
      this.settle(p, id);
      p.reject(error);
    }
    if (!this.closed) this.emit("fault", error);
  }

  request<T = any>(
    type: string,
    fields: Record<string, unknown> = {},
    timeoutMs = 30000,
    signal?: AbortSignal,
  ): Promise<T> {
    const child = this.child;
    if (!child || this.closed)
      return Promise.reject(new Error("Pi RPC is not running."));
    if (signal?.aborted)
      return Promise.reject(new Error(`RPC request aborted: ${type}`));
    const id = `bench-${++this.sequence}`;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const onAbort = () => {
      const p = this.pending.get(id);
      if (!p) return;
      this.settle(p, id);
      p.reject(new Error(`RPC request aborted: ${type}`));
    };
    const timer = setTimeout(() => {
      const p = this.pending.get(id);
      if (!p) return;
      this.settle(p, id);
      p.reject(new Error(`Pi RPC timeout: ${type}`));
    }, timeoutMs);
    const pending: Pending = {
      resolve: (value) => resolve(value as T),
      reject,
      timer,
      cleanup: () => signal?.removeEventListener("abort", onAbort),
    };
    this.pending.set(id, pending);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return promise;
    }
    const onWriteError = (error?: Error | null) => {
      const p = this.pending.get(id);
      if (!p || !error) return;
      this.settle(p, id);
      p.reject(error);
    };
    try {
      child.stdin.write(JSON.stringify({ ...fields, type, id }) + "\n", onWriteError);
    } catch (error) {
      const p = this.pending.get(id);
      if (p) {
        this.settle(p, id);
        p.reject(error as Error);
      }
    }
    return promise;
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.closed = true;
    for (const [id, p] of [...this.pending]) {
      this.settle(p, id);
      p.reject(new Error("Pi RPC stopped."));
    }
    const child = this.child;
    this.stopping = (async () => {
      try {
        if (!child) return;
        try {
          child.stdin.end();
        } catch {
          // stdin may already be destroyed.
        }
        await terminate(child);
      } catch {
        // Cleanup never rejects.
      }
    })();
    return this.stopping;
  }
}
