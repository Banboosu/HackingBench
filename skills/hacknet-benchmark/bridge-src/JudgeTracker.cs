using Hacknet;
using HarmonyLib;
using System.Globalization;
using System.Text;

namespace HnpfMcpBridge;

/// <summary>
/// Authoritative game-over / victory / mission-completion tracker.
/// Never exposes internal goal sources or progression flags to player tools.
/// </summary>
public static class JudgeTracker
{
    private static readonly object Gate = new object();
    private static readonly HashSet<ActiveMission> FinishedMissions = new HashSet<ActiveMission>(ReferenceComparer<ActiveMission>.Instance);

    private static bool _gameOverLatched;
    private static string _gameOverReason;
    private static long _gameOverGameTimeMs;
    private static bool _gameOverMarkerWritten;
    private static bool _victoryLatched;
    private static long _victoryGameTimeMs;
    private static bool _victoryFileWritten;
    private static bool _tutorialDoneLatched;
    private static OS _traceActiveOs;
    private static long _lastTraceActiveMs;

    public static long GameTimeMs(OS os)
        => os == null ? 0L : Math.Max(0L, (long)(OS.currentElapsedTime * 1000.0));

    public static int FinishedMissionCount
    {
        get { lock (Gate) return FinishedMissions.Count; }
    }

    public static bool GameOverLatched
    {
        get { lock (Gate) return _gameOverLatched; }
    }

    public static string GameOverReason
    {
        get { lock (Gate) return _gameOverReason; }
    }

    public static bool VictoryLatched
    {
        get { lock (Gate) return _victoryLatched; }
    }

    public static void LatchGameOver(string reason, OS os)
    {
        long gameTimeMs = GameTimeMs(os);
        lock (Gate)
        {
            if (_gameOverLatched) return;
            _gameOverLatched = true;
            _gameOverReason = reason == "traced" ? "traced" : "crashed";
            _gameOverGameTimeMs = gameTimeMs;
        }
        Console.WriteLine($"HackingBench: game over latched ({reason}) at gameTimeMs={gameTimeMs}.");
        TryWriteGameOverMarkerOnce();
    }

    public static void LatchVictory(OS os)
    {
        long gameTimeMs = GameTimeMs(os);
        bool first = false;
        lock (Gate)
        {
            if (!_victoryLatched)
            {
                _victoryLatched = true;
                _victoryGameTimeMs = gameTimeMs;
                first = true;
            }
        }
        if (first) Console.WriteLine($"HackingBench: victory latched at gameTimeMs={gameTimeMs}.");
        TryWriteVictoryMarkerOnce(gameTimeMs);
    }

    public static void OnMissionFinished(ActiveMission mission)
    {
        if (mission == null) return;
        lock (Gate) FinishedMissions.Add(mission);
    }

    public static void TryWriteGameOverMarkerOnce()
    {
        string reason;
        long gameTimeMs;
        lock (Gate)
        {
            if (!_gameOverLatched || _gameOverMarkerWritten) return;
            reason = _gameOverReason ?? "crashed";
            gameTimeMs = _gameOverGameTimeMs;
        }

        string path = Environment.GetEnvironmentVariable("HACKINGBENCH_GAME_OVER_FILE");
        if (string.IsNullOrWhiteSpace(path))
        {
            lock (Gate) _gameOverMarkerWritten = true;
            return;
        }

        try
        {
            if (File.Exists(path))
            {
                lock (Gate) _gameOverMarkerWritten = true;
                return;
            }
            string dir = Path.GetDirectoryName(Path.GetFullPath(path));
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);

            var payload = new Dictionary<string, object>
            {
                ["version"] = 1,
                ["reason"] = reason,
                ["at"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture),
                ["gameTimeMs"] = gameTimeMs,
            };
            string tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(tmp, JsonRpc.Serialize(payload), new UTF8Encoding(false));
                if (!File.Exists(path)) File.Move(tmp, path);
            }
            finally
            {
                try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
            }
            lock (Gate) _gameOverMarkerWritten = true;
        }
        catch (Exception ex)
        {
            HnpfMcpBridgePlugin.LogWarn("Failed to write game-over marker (will retry): " + ex.Message);
        }
    }

    private static void TryWriteVictoryMarkerOnce(long gameTimeMs)
    {
        lock (Gate) { if (_victoryFileWritten) return; }
        string path = Environment.GetEnvironmentVariable("HACKINGBENCH_VICTORY_FILE");
        if (string.IsNullOrWhiteSpace(path))
        {
            lock (Gate) _victoryFileWritten = true;
            return;
        }
        try
        {
            if (!File.Exists(path))
            {
                string dir = Path.GetDirectoryName(Path.GetFullPath(path));
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                var payload = new Dictionary<string, object>
                {
                    ["version"] = 1,
                    ["at"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture),
                    ["gameTimeMs"] = gameTimeMs,
                };
                string tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
                try
                {
                    File.WriteAllText(tmp, JsonRpc.Serialize(payload), new UTF8Encoding(false));
                    if (!File.Exists(path)) File.Move(tmp, path);
                }
                finally
                {
                    try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
                }
            }
            lock (Gate) _victoryFileWritten = true;
        }
        catch (Exception ex)
        {
            HnpfMcpBridgePlugin.LogWarn("Failed to write victory marker: " + ex.Message);
        }
    }

    public static bool IsTutorialProcessPresent(OS os)
        => os?.exes != null && os.exes.OfType<AdvancedTutorial>().Any(t => !t.isExiting && !t.needsRemoval);

    public static bool IsTutorialDoneNow(OS os)
    {
        if (os.Flags != null && os.Flags.HasFlag("TutorialComplete")) return true;
        if (os.initShowsTutorial == false && !IsTutorialProcessPresent(os) && !os.bootingUp)
        {
            var inbox = MailAdapter.TryGetPlayerInbox(os);
            if (inbox != null && inbox.files != null && inbox.files.Count > 0) return true;
        }
        return false;
    }

    private const long TraceRecentWindowMs = 5000;

    public static void RecordTraceActivity(OS os)
    {
        try
        {
            if (os?.TraceDangerSequence == null) return;
            if (os.TraceDangerSequence.IsActive || (int)os.TraceDangerSequence.state != 0)
            {
                lock (Gate)
                {
                    _traceActiveOs = os;
                    _lastTraceActiveMs = MonotonicNowMs();
                }
            }
        }
        catch { }
    }

    public static bool IsTraceActiveNowOrRecently(OS os)
    {
        if (os == null) return false;
        try
        {
            if (os.TraceDangerSequence != null && (os.TraceDangerSequence.IsActive || (int)os.TraceDangerSequence.state != 0))
                return true;
            lock (Gate)
            {
                return ReferenceEquals(os, _traceActiveOs)
                    && _lastTraceActiveMs > 0
                    && MonotonicNowMs() - _lastTraceActiveMs <= TraceRecentWindowMs;
            }
        }
        catch { return false; }
    }

    private static long MonotonicNowMs()
        => (long)(System.Diagnostics.Stopwatch.GetTimestamp() * (1000.0 / System.Diagnostics.Stopwatch.Frequency));

    public static void CheckFrame(OS os)
    {
        if (os == null) return;
        try
        {
            RecordTraceActivity(os);
            // Note: in vanilla TraceDangerSequence.Update AND Pathfinder's PreventSkippingETAS.ETASGameover,
            // `state = 4` is IMMEDIATELY overwritten by CancelTraceDangerSequence() (state = 0, IsActive = false)
            // before Game.Exit() runs. So `Game.Exit` Prefix (below) is the authoritative catch via
            // IsTraceActiveNowOrRecently; this check is only an extra guard for non-exiting variants.
            if (os.TraceDangerSequence != null && (int)os.TraceDangerSequence.state == 4)
                LatchGameOver("traced", os);
            if (os.Flags != null && os.Flags.HasFlag("Victory"))
                LatchVictory(os);
            if (IsTutorialDoneNow(os)) lock (Gate) _tutorialDoneLatched = true;
            TryWriteGameOverMarkerOnce();
        }
        catch (Exception ex)
        {
            HnpfMcpBridgePlugin.LogWarn("JudgeTracker frame check error: " + ex.Message);
        }
    }

    public static Dictionary<string, object> BuildJudge(OS os)
    {
        if (os == null) throw new InvalidOperationException("Game OS is not loaded yet.");
        bool victory, gameOver, tutorialLatched;
        string gameOverReason;
        long victoryMs = 0, gameOverMs = 0;
        int missionsFinished;
        lock (Gate)
        {
            victory = _victoryLatched || (os.Flags != null && os.Flags.HasFlag("Victory"));
            if (victory && !_victoryLatched) { _victoryLatched = true; _victoryGameTimeMs = GameTimeMs(os); }
            gameOver = _gameOverLatched;
            gameOverReason = _gameOverReason;
            victoryMs = _victoryGameTimeMs;
            gameOverMs = _gameOverGameTimeMs;
            tutorialLatched = _tutorialDoneLatched;
            missionsFinished = FinishedMissions.Count;
        }

        var result = new Dictionary<string, object>
        {
            ["completed"] = victory,
            ["victory"] = victory,
            ["endingActive"] = os.endingSequence != null && os.endingSequence.IsActive,
            ["gameOver"] = gameOver,
            ["milestones"] = new Dictionary<string, object>
            {
                ["tutorialDone"] = tutorialLatched || IsTutorialDoneNow(os),
                ["missionsFinished"] = missionsFinished,
                ["victory"] = victory,
            },
            ["gameTimeMs"] = GameTimeMs(os),
            ["saveRoot"] = StorageIsolation.GetLocalSaveRootOrEmpty(),
        };
        if (victory) result["victoryGameTimeMs"] = victoryMs;
        if (gameOver)
        {
            result["gameOverReason"] = gameOverReason ?? "crashed";
            result["gameOverGameTimeMs"] = gameOverMs;
        }
        return result;
    }
}

// Local reboot (OS.rebootThisComputer) and blue-screen reset (OS.thisComputerCrashed) call each other
// and are SURVIVABLE (including the initial OS.LoadContent boot sequence at gameTimeMs=0).
// They are ONLY game-over events when a trace danger sequence is active (trace catching the player).
[HarmonyPatch(typeof(OS), nameof(OS.thisComputerCrashed))]
public static class JudgeCrashPatch
{
    public static void Prefix(OS __instance)
    {
        if (JudgeTracker.IsTraceActiveNowOrRecently(__instance))
            JudgeTracker.LatchGameOver("traced", __instance);
    }
}

[HarmonyPatch(typeof(OS), nameof(OS.rebootThisComputer))]
public static class JudgeRebootPatch
{
    public static void Prefix(OS __instance)
    {
        if (JudgeTracker.IsTraceActiveNowOrRecently(__instance))
            JudgeTracker.LatchGameOver("traced", __instance);
    }
}

// Authoritative pre-exit catch for ALL terminal trace paths: vanilla TraceDangerSequence.Update
// timeout and Pathfinder ETASGameover both call Game.Exit() AFTER CancelTraceDangerSequence() has
// already reset state/IsActive. Latching here writes game-over.json synchronously BEFORE the
// game process terminates, so the runner never misclassifies trace deaths as infra_error.
[HarmonyPatch(typeof(Microsoft.Xna.Framework.Game), nameof(Microsoft.Xna.Framework.Game.Exit))]
public static class JudgeGameExitPatch
{
    public static void Prefix()
    {
        var os = BenchRuntime.FindActiveOs();
        if (os != null && JudgeTracker.IsTraceActiveNowOrRecently(os))
            JudgeTracker.LatchGameOver("traced", os);
    }
}

[HarmonyPatch(typeof(ActiveMission), nameof(ActiveMission.finish))]
public static class JudgeMissionFinishPatch
{
    public static void Postfix(ActiveMission __instance) => JudgeTracker.OnMissionFinished(__instance);
}

[HarmonyPatch(typeof(EndingSequenceModule), nameof(EndingSequenceModule.CompleteAndReturnToMenu))]
public static class JudgeVictoryPatch
{
    public static void Postfix(EndingSequenceModule __instance) => JudgeTracker.LatchVictory(__instance?.os);
}
