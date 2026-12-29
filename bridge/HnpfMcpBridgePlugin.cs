using BepInEx;
using BepInEx.Hacknet;
using HarmonyLib;
using System.Reflection;

namespace HnpfMcpBridge;

/// <summary>
/// Standalone HackingBench bridge plugin. Single main-thread pump on Game1.Update,
/// role-separated NamedPipe auth, no in-game mcp command, no vendor Executor code.
/// </summary>
[BepInPlugin(ModGUID, ModName, Version)]
public class HnpfMcpBridgePlugin : HacknetPlugin
{
    public const string ModGUID = "com.HnpfMcp.Bridge";
    public const string ModName = "HackingBench Bridge";
    public const string Version = "0.3.0";

    private static HnpfMcpBridgePlugin _instance;
    private static Harmony _harmony;
    private static string _pipeName = "hnpf-bench-bridge";
    private static string _playerToken = "";
    private static string _controlToken = "";

    public static BenchPipeServer Pipe { get; private set; }

    public static string PipeName => _pipeName;

    public static void LogInfo(string message)
    {
        if (_instance != null) _instance.Log?.LogInfo(message);
        else Console.WriteLine("[" + ModName + "] " + message);
    }

    public static void LogWarn(string message)
    {
        if (_instance != null) _instance.Log?.LogWarning(message);
        else Console.WriteLine("[" + ModName + " WARN] " + message);
    }

    public static void LogError(string message)
    {
        if (_instance != null) _instance.Log?.LogError(message);
        else Console.WriteLine("[" + ModName + " ERROR] " + message);
    }

    public override bool Load()
    {
        _instance = this;
        try
        {
            _pipeName = Config.Bind("Pipe", "Name", "hnpf-bench-bridge", "NamedPipe name for the benchmark bridge.").Value;
            _playerToken = Config.Bind("Pipe", "Token", "", "Player connection token.").Value ?? "";
            _controlToken = Config.Bind("Pipe", "ControlToken", "", "Control connection token.").Value ?? "";
            Config.Bind("Pipe", "AutoToken", false, "Never auto-generate tokens.");

            string docsEnv = Environment.GetEnvironmentVariable("HACKINGBENCH_DOCUMENTS");
            if (string.IsNullOrWhiteSpace(docsEnv) || !Path.IsPathRooted(docsEnv))
            {
                StorageIsolation.StartupError = "HACKINGBENCH_DOCUMENTS environment variable is missing or invalid at bridge startup.";
                LogError(StorageIsolation.StartupError);
            }

            if (string.IsNullOrEmpty(_playerToken) || string.IsNullOrEmpty(_controlToken)
                || string.Equals(_playerToken, _controlToken, StringComparison.Ordinal))
                LogError("Pipe Token and ControlToken must be non-empty and distinct; authentication will fail closed.");

            Pipe = new BenchPipeServer(_pipeName, _playerToken, _controlToken);
            Pipe.Start();

            _harmony = new Harmony(ModGUID);
            _harmony.PatchAll(typeof(HnpfMcpBridgePlugin).Assembly);
            LogInfo($"loaded. pipe='{_pipeName}' (control/player dual-token, single Game1.Update pump).");
            return true;
        }
        catch (Exception ex)
        {
            LogError("Bridge Load failed: " + ex);
            return false;
        }
    }

    public override bool Unload()
    {
        try { Pipe?.Stop(); } catch { }
        Pipe = null;
        try { _harmony?.UnpatchSelf(); } catch { }
        _harmony = null;
        _instance = null;
        return base.Unload();
    }
}
