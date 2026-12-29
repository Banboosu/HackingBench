export const RESUME_PROMPT =
  "The operator resumed this same attempt after a model/API failure. The game kept running while model requests were paused. First use hn_screen to refresh the current game state, then continue toward the campaign ending. Previously completed tool calls and their results are already in this conversation: do not blindly replay them. If unable to progress, use hn_give_up.";

export type ProviderErrorKind = "retryable" | "auth" | "request";

export function classifyProviderError(message: string): ProviderErrorKind {
  if (/(?<![:\d])(?:429|5\d\d)(?!\d)|\brate[- ]?limit\b|\boverloaded\b/i.test(message))
    return "retryable";
  if (
    /(?<![:\d])(?:401|403)(?!\d)|\binvalid[_ ]api[_ ]key\b|\bunauthorized\b|\bauthentication failed\b|\bincorrect api key\b/i.test(
      message,
    )
  )
    return "auth";
  if (
    /(?<![:\d])400(?!\d)|\binvalid_request_error\b|\bcontext[_ ](?:length|window)(?:\b|_)|\bmaximum context\b|\btoo many tokens\b|\bcontent[_ ]filter\b/i.test(
      message,
    )
  )
    return "request";
  return "retryable";
}

/** Deterministic pi-side rejection where no prompt turn was started. */
export class ResumeRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeRejectedError";
  }
}

export interface ProviderRecoveryHooks {
  restart: () => Promise<void>;
  paused: (reason: string, kind?: ProviderErrorKind) => void;
  resumed: () => void;
  fatal: (error: Error) => void;
  rejected?: (error: Error) => void;
  now?: () => number;
}

type RecoveryState = "running" | "paused" | "resuming" | "closed";

/** Recovery is allowed only at agent_settled, never by replaying tool calls. */
export class ProviderRecovery {
  private state: RecoveryState = "running";
  private pausedAt?: number;
  private elapsed = 0;
  private count = 0;
  constructor(private hooks: ProviderRecoveryHooks) {}
  private now(): number {
    return (this.hooks.now ?? (() => performance.now()))();
  }
  get paused(): boolean {
    return this.state === "paused" || this.state === "resuming";
  }
  snapshot(): { providerPauses: number; providerPauseMs: number } {
    return {
      providerPauses: this.count,
      providerPauseMs:
        this.elapsed +
        (this.pausedAt === undefined
          ? 0
          : Math.max(0, this.now() - this.pausedAt)),
    };
  }
  /** True means the normal automatic continuation may proceed. */
  settled(error: string): boolean {
    if (this.state === "running") {
      if (!error) return true;
      this.state = "paused";
      this.pausedAt = this.now();
      this.count++;
      this.hooks.paused(error, classifyProviderError(error));
      return false;
    }
    if (this.state === "resuming") {
      if (!error) return false;
      // Close the previous segment first, then start a fresh pause segment.
      this.endPause();
      this.state = "paused";
      this.pausedAt = this.now();
      this.count++;
      this.hooks.paused(error, classifyProviderError(error));
      return false;
    }
    return false;
  }
  private endPause(): void {
    if (this.pausedAt === undefined) return;
    this.elapsed += Math.max(0, this.now() - this.pausedAt);
    this.pausedAt = undefined;
  }
  async resume(): Promise<void> {
    if (this.state !== "paused")
      throw new Error(
        "No paused model session. /retry only continues a live paused run; use /start for a new attempt.",
      );
    // Claim synchronously without ending the pause clock: pause time includes
    // the resume RPC round-trip and ends only when restart is confirmed.
    this.state = "resuming";
    try {
      await this.hooks.restart();
    } catch (error) {
      if (this.state === "resuming") {
        this.state = "paused";
        this.hooks.rejected?.(error as Error);
      }
      throw error;
    }
    // A failure during restart (or close()) already moved us out of resuming.
    if (this.state !== "resuming") return;
    this.state = "running";
    this.endPause();
    this.hooks.resumed();
  }
  close(): void {
    if (this.state === "closed") return;
    this.endPause();
    this.state = "closed";
  }
}
