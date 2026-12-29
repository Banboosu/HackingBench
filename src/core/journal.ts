import { appendFile } from "node:fs/promises";
import path from "node:path";
import { redact } from "./safety.js";

type JournalFile = "events.jsonl" | "commands.jsonl";

export class Journal {
  private queues: Record<JournalFile, string[]> = {
    "events.jsonl": [],
    "commands.jsonl": [],
  };
  private chains: Record<JournalFile, Promise<void>> = {
    "events.jsonl": Promise.resolve(),
    "commands.jsonl": Promise.resolve(),
  };
  private scheduled: Record<JournalFile, boolean> = {
    "events.jsonl": false,
    "commands.jsonl": false,
  };
  private failed = false;
  private closed = false;

  constructor(
    private folder: string,
    private secrets: string[],
    private onError?: (error: Error) => void,
  ) {}

  append(file: JournalFile, record: unknown): void {
    if (this.closed || this.failed) return;
    try {
      const encoded = JSON.stringify(
        { at: new Date().toISOString(), record },
        (key, value) => {
          if (
            key === "data" &&
            typeof value === "string" &&
            value.length > 100000
          )
            return "[large binary payload omitted]";
          return typeof value === "string"
            ? redact(value, this.secrets)
            : value;
        },
      );
      this.queues[file].push(encoded + "\n");
      this.schedule(file);
    } catch (error) {
      this.noteFailure(error as Error);
    }
  }

  private schedule(file: JournalFile): void {
    if (this.scheduled[file]) return;
    this.scheduled[file] = true;
    this.chains[file] = this.chains[file].then(async () => {
      try {
        while (this.queues[file].length && !this.failed) {
          const batch = this.queues[file].splice(0);
          await appendFile(
            path.join(this.folder, file),
            batch.join(""),
            { mode: 0o600 },
          );
        }
      } catch (error) {
        this.failed = true;
        this.queues["events.jsonl"].length = 0;
        this.queues["commands.jsonl"].length = 0;
        this.noteFailure(error as Error);
      } finally {
        this.scheduled[file] = false;
      }
    });
  }

  private noteFailure(error: Error): void {
    try {
      this.onError?.(error);
    } catch {
      // Error reporting must never throw into the runner.
    }
  }

  async flush(): Promise<void> {
    for (;;) {
      const a = this.chains["events.jsonl"];
      const b = this.chains["commands.jsonl"];
      await Promise.all([a, b]);
      if (
        a === this.chains["events.jsonl"] &&
        b === this.chains["commands.jsonl"]
      )
        return;
    }
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
    }
    await this.flush();
  }
}
