import net from "node:net";
import { EventEmitter } from "node:events";
import { JsonLines } from "../core/jsonl.js";
import type { BridgeRole } from "./protocol.js";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort: () => void;
}

interface BridgeOptions {
  role?: BridgeRole;
  maxFrameBytes?: number;
}

/**
 * JSONL named-pipe bridge client with 32 MiB framing, request expiry, best-effort
 * server cancellation on timeout/abort, and deterministic listener cleanup.
 */
export class Bridge extends EventEmitter {
  private socket?: net.Socket;
  private pending = new Map<number, Pending>();
  private sequence = 0;
  private cancelSequence = 0;
  role?: BridgeRole;

  constructor(
    readonly pipe: string,
    private token: string,
    private timeoutMs = 8000,
    private options: BridgeOptions = {},
  ) {
    super();
    this.role = options.role;
  }

  get connected(): boolean {
    return !!this.socket && !this.socket.destroyed;
  }

  private settle(id: number, run: (p: Pending) => void): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    p.signal?.removeEventListener("abort", p.onAbort);
    run(p);
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.socket) throw new Error("Bridge connection already created.");
    signal?.throwIfAborted();
    // `\\.\pipe\...` (Windows) or filesystem path (POSIX) by default; `tcp://host:port`
    // allows a loopback TCP relay (e.g. host client -> Wine NamedPipe bridge).
    const socket = this.pipe.startsWith("tcp://")
      ? (() => {
          const u = new URL(this.pipe);
          const port = Number(u.port);
          if (u.protocol !== "tcp:" || !u.hostname || !Number.isInteger(port) || port < 1 || port > 65535)
            throw new Error(`Invalid tcp:// bridge endpoint: ${this.pipe}`);
          return net.createConnection({ host: u.hostname, port });
        })()
      : net.createConnection(this.pipe);
    this.socket = socket;
    const parser = new JsonLines(
      (record) => {
        if (!record || typeof record !== "object") {
          this.close(new Error("Bridge received malformed frame."));
          return;
        }
        if (record.event) {
          try {
            this.emit("event", record);
          } catch {
            // Listener errors must not break bridge framing.
          }
          return;
        }
        const id = Number(record.id);
        if (!this.pending.has(id)) return;
        if (record.error) {
          const message =
            record.error.message ?? "Bridge request failed.";
          this.settle(id, (p) =>
            p.reject(new Error(`Bridge ${record.error.code}: ${message}`)),
          );
        } else {
          this.settle(id, (p) => p.resolve(record.result));
        }
      },
      this.options.maxFrameBytes ?? 32 * 1024 * 1024,
    );
    socket.on("data", (b) => {
      if (this.socket !== socket) return;
      try {
        parser.push(b);
      } catch (e) {
        this.close(e as Error);
      }
    });
    socket.on("error", (e) => {
      if (this.socket === socket) this.close(e);
    });
    socket.on("close", () => {
      if (this.socket === socket)
        this.close(new Error("Bridge disconnected."));
    });

    const opened = Promise.withResolvers<void>();
    const connectTimer = setTimeout(() => {
      const error = new Error("Bridge connect timed out.");
      finishOpen(error);
      this.close(error);
    }, this.timeoutMs);
    const onAbort = () => {
      const error = new Error("Bridge connect aborted.");
      finishOpen(error);
      this.close(error);
    };
    const onConnect = () => finishOpen();
    const onError = (error: Error) => finishOpen(error);
    const finishOpen = (error?: Error) => {
      clearTimeout(connectTimer);
      signal?.removeEventListener("abort", onAbort);
      socket.off("connect", onConnect);
      socket.off("error", onError);
      if (error) opened.reject(error);
      else opened.resolve();
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await opened.promise;
      const auth = await this.call<{
        authenticated?: boolean;
        role?: BridgeRole;
      }>(
        "auth",
        { token: this.token },
        signal,
        Math.min(this.timeoutMs, 8000),
      );
      if (auth?.authenticated !== true) {
        this.close();
        throw new Error("Bridge authentication failed.");
      }
      if (
        this.options.role &&
        auth.role !== undefined &&
        auth.role !== this.options.role
      ) {
        const message = `Bridge role mismatch: expected ${this.options.role}, got ${auth.role}.`;
        this.close(new Error(message));
        throw new Error(message);
      }
      this.role = auth.role ?? this.options.role;
    } catch (e) {
      this.close(e as Error);
      throw e;
    }
  }

  private sendCancel(targetId: number): void {
    const socket = this.socket;
    if (!socket || socket.destroyed) return;
    try {
      socket.write(
        `${JSON.stringify({
          id: -(++this.cancelSequence),
          method: "cancel",
          params: { targetId },
        })}\n`,
      );
    } catch {
      // Best-effort cancellation only; bridge may already be closing.
    }
  }

  async call<T = any>(
    method: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    const socket = this.socket;
    if (!this.connected || !socket)
      throw new Error("Bridge is not connected.");
    signal?.throwIfAborted();
    const id = ++this.sequence;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const onAbort = () => {
      this.settle(id, (p) => {
        this.sendCancel(id);
        p.reject(
          new Error(
            "Bridge request aborted; submitted game actions are not rolled back.",
          ),
        );
      });
    };
    const timer = setTimeout(() => {
      this.settle(id, (p) => {
        this.sendCancel(id);
        p.reject(
          new Error(
            `Bridge request timed out: ${method}. Do not blindly retry mutations.`,
          ),
        );
      });
    }, timeoutMs);
    this.pending.set(id, {
      resolve: (value) => resolve(value as T),
      reject,
      timer,
      signal,
      onAbort,
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.write(
      `${JSON.stringify({ id, method, params, expiresAt: Date.now() + timeoutMs })}\n`,
      (err) => {
        if (err) {
          // Only fail if this request is still pending (write callback may run
          // after a local timeout/abort already settled and deleted it).
          this.settle(id, (p) => p.reject(err));
        }
      },
    );
    return promise;
  }

  close(error = new Error("Bridge closed.")): void {
    const socket = this.socket;
    this.socket = undefined;
    for (const id of [...this.pending.keys()])
      this.settle(id, (p) => p.reject(error));
    socket?.destroy();
  }
}
