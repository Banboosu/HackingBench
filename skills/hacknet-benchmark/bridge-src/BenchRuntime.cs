using Hacknet;
using HarmonyLib;
using System.Diagnostics;

namespace HnpfMcpBridge;

public interface IBenchCoopOp
{
    QueuedRequest Q { get; }
    bool Tick(BenchPipeServer server, QueuedRequest q);
}

/// <summary>
/// The single main-thread bridge pump (Game1.Update Postfix only).
/// Syncs TermLog, ticks JudgeTracker and cooperative ops, dispatches immediate
/// handlers and enforces request expiry / disconnect / cancellation checks.
/// </summary>
public static class BenchRuntime
{
    public static readonly TermLog Log = new TermLog();
    public static readonly InputSyncTracker InputSync = new InputSyncTracker();

    private static readonly object PumpGate = new object();
    private static readonly List<IBenchCoopOp> ActiveOps = new List<IBenchCoopOp>();
    private static int _activeThreads;
    private static OS _lastOs;
    private static long _judgeErrNextLogMs;
    private static long _opsErrNextLogMs;

    public static int ActiveCommandThreads => Volatile.Read(ref _activeThreads);
    internal static void OnThreadExecuteStart() => Interlocked.Increment(ref _activeThreads);
    internal static void OnThreadExecuteEnd() => Interlocked.Decrement(ref _activeThreads);

    public static long MonotonicMs() => Stopwatch.GetTimestamp() * 1000L / Stopwatch.Frequency;
    private static long UtcNowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public static OS FindActiveOs()
    {
        try
        {
            var sman = Game1.getSingleton()?.sman;
            if (sman?.screens == null) return null;
            return sman.screens.OfType<OS>().LastOrDefault(s => !s.HasExitedAndEnded)
                ?? sman.screensToUpdate?.OfType<OS>().LastOrDefault(s => !s.HasExitedAndEnded);
        }
        catch { return null; }
    }

    public static void PumpMainThread()
    {
        if (!Monitor.TryEnter(PumpGate)) return;
        try
        {
            var server = HnpfMcpBridgePlugin.Pipe;
            if (server == null) return;

            OS os = FindActiveOs();
            if (!ReferenceEquals(os, _lastOs))
            {
                _lastOs = os;
                InputSync.Reset();
                Log.NotifyReset();
            }
            if (os?.terminal != null)
            {
                try { Log.Sync(os.terminal.history.ToArray()); } catch { }
            }

            // Stage isolation: an exception in judge/observation tracking or in one
            // cooperative op must NEVER prevent DispatchNew from servicing the pipe,
            // otherwise the game looks alive while every bridge call times out.
            try { JudgeTracker.CheckFrame(os); }
            catch (Exception ex) { LogStageErrorThrottled(ref _judgeErrNextLogMs, "JudgeTracker.CheckFrame", ex); }

            try { TickOps(server, os); }
            catch (Exception ex) { LogStageErrorThrottled(ref _opsErrNextLogMs, "TickOps", ex); }

            DispatchNew(server, os);
        }
        catch (Exception ex)
        {
            HnpfMcpBridgePlugin.LogWarn("Pump error: " + ex.Message);
        }
        finally { Monitor.Exit(PumpGate); }
    }

    private static void LogStageErrorThrottled(ref long nextAllowedMs, string stage, Exception ex)
    {
        try
        {
            long now = MonotonicMs();
            if (now < nextAllowedMs) return;
            nextAllowedMs = now + 10000;
            HnpfMcpBridgePlugin.LogWarn(stage + " error: " + ex.GetType().Name + ": " + ex.Message);
        }
        catch { }
    }

    private static void TickOps(BenchPipeServer server, OS os)
    {
        for (int i = 0; i < ActiveOps.Count;)
        {
            var item = ActiveOps[i];
            bool done;
            try { done = item.Tick(server, item.Q); }
            catch (Exception ex)
            {
                FailSafe(server, item.Q, ex);
                done = true;
            }
            if (done)
            {
                if (item is CommandOp) _commandOpActive = false;
                ActiveOps.RemoveAt(i);
            }
            else i++;
        }
    }

    private static bool _commandOpActive;

    private static void DispatchNew(BenchPipeServer server, OS os)
    {
        int budget = 16;
        while (budget-- > 0 && server.TryDequeue(out var q))
        {
            if (q.Client.IsClosed) { server.Drop(q); continue; }
            if (q.Client.IsCancelled(q.Id))
            {
                q.Client.ForgetCancelled(q.Id);
                server.Drop(q);
                continue;
            }
            if (q.ExpiresAt > 0 && UtcNowMs() > q.ExpiresAt)
            {
                server.Fail(q, 408, "expired before execution");
                continue;
            }

            try
            {
                switch (q.Request.Method)
                {
                    case "menu.status":
                        server.Complete(q, MenuHandlers.Status(q.Params));
                        break;
                    case "menu.start_vanilla":
                        server.Complete(q, MenuHandlers.StartVanilla(q.Params));
                        break;
                    case "bench.judge":
                        server.Complete(q, JudgeTracker.BuildJudge(os));
                        break;
                    case "bench.screen":
                        if (os == null) throw new InvalidOperationException("Game OS is not loaded yet.");
                        server.Complete(q, BenchMethods.BuildPlayerView(os));
                        break;
                    case "bench.terminal":
                    {
                        long sinceVal = q.Request.Long("sinceSeq", 0);
                        long? sinceSeq = sinceVal > 0 ? sinceVal : (long?)null;
                        int limit = q.Request.Int("limit", 120);
                        server.Complete(q, BenchMethods.TerminalRead(os, sinceSeq, limit));
                        break;
                    }
                    case "bench.command":
                    {
                        if (os == null) throw new InvalidOperationException("Game OS is not loaded yet.");
                        string raw = ParamReader.Str(q.Params, "cmd");
                        string policyReason = CommandPolicy.Validate(raw, out string normalized);
                        if (policyReason != null)
                        {
                            server.Complete(q, BenchMethods.RejectedCommand(os, raw, policyReason));
                            break;
                        }
                        string preReason = CheckCommandPreconditions(os, out string r) ? null : r;
                        if (_commandOpActive || ActiveOps.OfType<CommandOp>().Any()) preReason = "busy";
                        if (preReason != null)
                        {
                            server.Complete(q, BenchMethods.RejectedCommand(os, normalized, preReason));
                            break;
                        }
                        var op = new CommandOp(server, q, os, normalized, q.Request.Int("maxWaitMs", 4000));
                        _commandOpActive = true;
                        ActiveOps.Add(op);
                        break;
                    }
                    case "bench.input":
                    {
                        if (os == null) throw new InvalidOperationException("Game OS is not loaded yet.");
                        var fields = InputOp.ValidateFields(q.Params);
                        if (os.bootingUp || os.terminal == null || !os.terminal.preventingExecution || !os.terminal.usingTabExecution)
                            throw new InvalidOperationException("No interactive terminal prompt is waiting for input.");
                        ActiveOps.Add(new InputOp(server, q, os, fields));
                        break;
                    }
                    case "bench.capture":
                        ActiveOps.Add(new CaptureOp(server, q));
                        break;
                    case "bench.shell":
                        server.Complete(q, BenchMethods.Shell(os, q.Params));
                        break;
                    case "bench.tutorial":
                        if (string.Equals(ParamReader.Str(q.Params, "action"), "close", StringComparison.Ordinal) && q.Client.Role != "control")
                        {
                            server.Fail(q, 403, "Forbidden for role " + q.Client.Role);
                            break;
                        }
                        server.Complete(q, BenchMethods.Tutorial(os, q.Params));
                        break;
                    case "bench.mail":
                        server.Complete(q, BenchMethods.Mail(os, q.Params));
                        break;
                    case "bench.reply":
                        server.Complete(q, BenchMethods.Reply(os, q.Params));
                        break;
                    case "bench.hub":
                        server.Complete(q, HubAdapter.Handle(os, q.Params));
                        break;
                    default:
                        server.Fail(q, 403, "Forbidden or unknown method.");
                        break;
                }
            }
            catch (Exception ex)
            {
                FailSafe(server, q, ex);
            }
        }
    }

    internal static void FailSafe(BenchPipeServer server, QueuedRequest q, Exception ex)
    {
        string msg = ex is ArgumentException ? ex.Message : (string.IsNullOrWhiteSpace(ex.Message) ? "Request failed." : ex.Message);
        int code = ex is ArgumentException ? 400 : 500;
        server.Fail(q, code, msg);
    }

    private static bool CheckCommandPreconditions(OS os, out string reason)
    {
        var term = os.terminal;
        if (term == null) { reason = "not_ready"; return false; }
        if (os.bootingUp || !os.inputEnabled || !os.canRunContent) { reason = "not_ready"; return false; }
        if ((os.endingSequence != null && os.endingSequence.IsActive)
            || (os.TraceDangerSequence != null && os.TraceDangerSequence.IsActive))
        { reason = "not_ready"; return false; }
        if (term.inputLocked) { reason = "input_locked"; return false; }
        if (!term.visible) { reason = "terminal_hidden"; return false; }
        if (term.preventingExecution)
        { reason = term.usingTabExecution ? "awaiting_input" : "busy"; return false; }
        reason = null;
        return true;
    }

    private static bool IsExpiredOrGone(QueuedRequest q)
        => q.Client.IsClosed || (q.ExpiresAt > 0 && UtcNowMs() > q.ExpiresAt);

    private sealed class CommandOp : IBenchCoopOp
    {
        private readonly BenchPipeServer _server;
        private readonly QueuedRequest _q;
        private readonly OS _os;
        private readonly string _cmd;
        private readonly int _maxWaitMs;
        private readonly long _cursor;
        private readonly int _baselineThreads;
        private readonly long _startMs;
        private long _lastRowChangeMs;
        private long _lastSeenSeq;
        private string _lastPrompt;
        private long _lastPromptChangeMs;
        private bool _sawThread;

        public QueuedRequest Q => _q;

        public CommandOp(BenchPipeServer server, QueuedRequest q, OS os, string cmd, int maxWaitMs)
        {
            _server = server;
            _q = q;
            _os = os;
            _cmd = cmd;
            _maxWaitMs = Math.Max(500, Math.Min(20000, maxWaitMs));
            Log.Sync(os.terminal.history.ToArray());
            _cursor = Log.CurrentSeq;
            _baselineThreads = ActiveCommandThreads;
            _startMs = MonotonicMs();
            _lastRowChangeMs = _startMs;
            _lastPrompt = os.terminal.prompt;
            _lastPromptChangeMs = _startMs;

            os.terminal.currentLine = cmd;
            os.terminal.executeLine();
            Log.Sync(os.terminal.history.ToArray());
            _lastSeenSeq = Log.CurrentSeq;
            _lastRowChangeMs = MonotonicMs();
        }

        public bool Tick(BenchPipeServer server, QueuedRequest q)
        {
            if (q.Client.IsClosed || q.Client.IsCancelled(q.Id))
            {
                q.Client.ForgetCancelled(q.Id);
                server.Drop(q);
                return true;
            }
            if (IsExpiredOrGone(q))
            {
                server.Drop(q);
                return true;
            }

            long now = MonotonicMs();
            long elapsed = now - _startMs;
            if (Log.CurrentSeq != _lastSeenSeq) { _lastSeenSeq = Log.CurrentSeq; _lastRowChangeMs = now; }
            if (_os.terminal.prompt != _lastPrompt) { _lastPrompt = _os.terminal.prompt; _lastPromptChangeMs = now; }

            int threads = ActiveCommandThreads;
            if (threads > _baselineThreads) _sawThread = true;
            long quiet = now - _lastRowChangeMs;

            bool promptWaiting = _os.terminal.preventingExecution && _os.terminal.usingTabExecution
                && (InputSync.IsPollingReady(_os.terminal.runCommands.Count) || (elapsed > 1500 && now - _lastPromptChangeMs >= 300));
            if (promptWaiting) return Finish("awaiting_input", false);

            if (threads <= _baselineThreads)
            {
                if (_sawThread && quiet >= 150) return Finish("completed", false);
                if (!_sawThread && elapsed >= 300 && quiet >= 200) return Finish("completed", false);
            }

            if (elapsed >= _maxWaitMs) return Finish("running", true);
            return false;
        }

        private bool Finish(string status, bool partial)
        {
            var delta = Log.Read(_cursor, 120);
            var view = BenchMethods.BuildPlayerView(_os);
            view["ok"] = true;
            view["cmd"] = _cmd;
            view["status"] = status;
            view["partial"] = partial;
            view["lines"] = delta.Lines;
            view["nextSeq"] = delta.NextSeq;
            if (delta.Cleared) view["cleared"] = true;
            if (delta.Dropped > 0) view["dropped"] = delta.Dropped;
            _server.Complete(_q, view);
            return true;
        }
    }

    private sealed class InputOp : IBenchCoopOp
    {
        private readonly BenchPipeServer _server;
        private readonly QueuedRequest _q;
        private readonly OS _os;
        private readonly List<string> _fields;
        private readonly long _startCursor;
        private int _index;
        private bool _submitted;
        private long _fieldStartMs;
        private long _submitMs;
        private int _countBefore;
        private string _promptBefore;

        public QueuedRequest Q => _q;

        public static List<string> ValidateFields(Dictionary<string, object> p)
        {
            var fields = ParamReader.StringList(p, "fields");
            if (fields.Count == 0)
            {
                string text = ParamReader.Str(p, "text");
                if (text == null) throw new ArgumentException("Provide text or non-empty fields.");
                fields.Add(text);
            }
            foreach (var field in fields)
            {
                if (field == null || field.Length > 256
                    || field.Any(c => char.IsControl(c) || char.GetUnicodeCategory(c) == System.Globalization.UnicodeCategory.Format))
                    throw new ArgumentException("Prompt input fields must be at most 256 printable characters.");
            }
            return fields;
        }

        public InputOp(BenchPipeServer server, QueuedRequest q, OS os, List<string> fields)
        {
            _server = server;
            _q = q;
            _os = os;
            _fields = fields;
            Log.Sync(os.terminal.history.ToArray());
            _startCursor = Log.CurrentSeq;
            _fieldStartMs = MonotonicMs();
        }

        public bool Tick(BenchPipeServer server, QueuedRequest q)
        {
            if (q.Client.IsClosed || q.Client.IsCancelled(q.Id))
            {
                q.Client.ForgetCancelled(q.Id);
                server.Drop(q);
                return true;
            }
            if (IsExpiredOrGone(q))
            {
                server.Drop(q);
                return true;
            }

            long now = MonotonicMs();
            var term = _os.terminal;
            if (!_submitted)
            {
                bool awaiting = !_os.bootingUp && term.preventingExecution && term.usingTabExecution;
                if (!awaiting)
                {
                    CompleteResult(false, _index, "not_awaiting_input", "Terminal is no longer awaiting prompt input.");
                    return true;
                }
                if (InputSync.IsPollingReady(term.runCommands.Count))
                {
                    _countBefore = term.runCommands.Count;
                    _promptBefore = term.prompt;
                    term.currentLine = _fields[_index];
                    term.executeLine();
                    Log.Sync(term.history.ToArray());
                    _submitted = true;
                    _submitMs = now;
                }
                else if (now - _fieldStartMs >= 3000)
                {
                    CompleteResult(false, _index, "polling_not_ready", "Timed out waiting for prompt polling loop readiness.");
                    return true;
                }
                return false;
            }

            int currentCount = term.runCommands.Count;
            bool acknowledged = currentCount > _countBefore && (
                !term.preventingExecution || !term.usingTabExecution
                || (InputSync.IsPollingReady(currentCount) && (term.prompt != _promptBefore || now - _submitMs >= 500)));
            if (acknowledged)
            {
                _index++;
                if (_index >= _fields.Count)
                {
                    CompleteResult(true, _index, null, null);
                    return true;
                }
                _submitted = false;
                _fieldStartMs = now;
                return false;
            }

            if (now - _submitMs >= 5000)
            {
                int consumed = currentCount > _countBefore ? _index + 1 : _index;
                CompleteResult(false, consumed, "prompt_not_advanced", "Prompt did not advance after input within 5 seconds.");
                return true;
            }
            return false;
        }

        private void CompleteResult(bool ok, int consumed, string reason, string message)
        {
            Log.Sync(_os.terminal.history.ToArray());
            var delta = Log.Read(_startCursor, 120);
            var view = BenchMethods.BuildPlayerView(_os);
            view["ok"] = ok;
            view["consumed"] = consumed;
            view["fields"] = _fields.Count;
            if (reason != null) view["reason"] = reason;
            if (message != null) view["message"] = message;
            view["lines"] = delta.Lines;
            view["nextSeq"] = delta.NextSeq;
            if (delta.Cleared) view["cleared"] = true;
            _server.Complete(_q, view);
        }
    }

    private sealed class CaptureOp : IBenchCoopOp
    {
        private readonly BenchPipeServer _server;
        private readonly QueuedRequest _q;
        private readonly CaptureTicket _ticket;
        private readonly long _startMs;

        public QueuedRequest Q => _q;

        public CaptureOp(BenchPipeServer server, QueuedRequest q)
        {
            _server = server;
            _q = q;
            _ticket = ScreenshotCapture.RequestCapture();
            _startMs = MonotonicMs();
        }

        public bool Tick(BenchPipeServer server, QueuedRequest q)
        {
            if (q.Client.IsClosed || q.Client.IsCancelled(q.Id))
            {
                q.Client.ForgetCancelled(q.Id);
                server.Drop(q);
                return true;
            }
            if (_ticket.Done)
            {
                var result = ScreenshotCapture.ResultFor(_ticket, allowCachedFallback: true);
                if (result != null) server.Complete(q, result);
                else server.Fail(q, 500, _ticket.Error ?? "Screenshot capture failed.");
                return true;
            }
            if (MonotonicMs() - _startMs >= 3000)
            {
                var fallback = ScreenshotCapture.ResultFor(_ticket, allowCachedFallback: true);
                if (fallback != null) server.Complete(q, fallback);
                else server.Fail(q, 500, "Screenshot capture timed out.");
                return true;
            }
            return false;
        }
    }
}

[HarmonyPatch(typeof(Game1), nameof(Game1.Update))]
public static class BenchMainPumpPatch
{
    public static void Postfix() => BenchRuntime.PumpMainThread();
}

[HarmonyPatch(typeof(OS), nameof(OS.threadExecute))]
public static class OsThreadExecuteCountPatch
{
    public static void Prefix() => BenchRuntime.OnThreadExecuteStart();
    public static Exception Finalizer(Exception __exception)
    {
        BenchRuntime.OnThreadExecuteEnd();
        return __exception;
    }
}

[HarmonyPatch(typeof(Terminal), nameof(Terminal.commandsRun))]
public static class TerminalCommandsRunPatch
{
    public static void Postfix(int __result)
        => BenchRuntime.InputSync.RecordCall(Thread.CurrentThread.ManagedThreadId, __result);
}

[HarmonyPatch(typeof(Terminal), nameof(Terminal.reset))]
public static class TerminalResetPatch
{
    public static void Postfix() => BenchRuntime.Log.NotifyReset();
}
