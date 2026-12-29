using Hacknet;
using Hacknet.PlatformAPI.Storage;
using System.Text.RegularExpressions;

namespace HnpfMcpBridge;

/// <summary>
/// Control-only menu.status and menu.start_vanilla handlers.
/// Invoked exclusively by the single Game1.Update main-thread pump.
/// </summary>
public static class MenuHandlers
{
    public static Dictionary<string, object> Status(Dictionary<string, object> p)
    {
        string expectedRunDir = ParamReader.Str(p, "expectedRunDir");
        var local = StorageIsolation.Verify(expectedRunDir, runProbe: true);
        var os = BenchRuntime.FindActiveOs();
        return new Dictionary<string, object>
        {
            ["phase"] = os != null ? "game" : "menu",
            ["saveRoot"] = local.FolderPath,
            ["activeStorage"] = local.GetType().Name,
            ["remoteStorage"] = PlatformAPISettings.RemoteStorageRunning,
            ["isolated"] = true,
        };
    }

    public static Dictionary<string, object> StartVanilla(Dictionary<string, object> p)
    {
        string username = ParamReader.Str(p, "username");
        if (string.IsNullOrEmpty(username) || !Regex.IsMatch(username, "^bench[a-z0-9]{8,20}$"))
            throw new ArgumentException("Invalid benchmark account name.");

        string expectedRunDir = ParamReader.Str(p, "expectedRunDir");
        var local = StorageIsolation.Verify(expectedRunDir, runProbe: true);

        var sman = Game1.getSingleton()?.sman;
        var menu = FindMainMenu(sman);
        if (menu == null) throw new InvalidOperationException("Main menu is not active.");

        if (!SaveFileManager.CanCreateAccountForName(username))
            throw new InvalidOperationException("Account creation failed (name in use or invalid)");

        var start = menu.loginScreen?.StartNewGameForUsernameAndPass;
        if (start == null) throw new InvalidOperationException("Vanilla new-game delegate is unavailable.");

        start(username, Guid.NewGuid().ToString("N"));

        var osScreen = FindLiveOsForUser(sman, username);
        if (osScreen == null)
            throw new InvalidOperationException("Account creation failed (name in use or invalid)");

        try
        {
            bool inManifest = SaveFileManager.Accounts != null
                && SaveFileManager.Accounts.Any(a => string.Equals(a.Username, username, StringComparison.OrdinalIgnoreCase));
            if (!inManifest)
            {
                var manifest = local.GetSaveManifest();
                bool inLocal = manifest?.Accounts != null
                    && manifest.Accounts.Any(a => string.Equals(a.Username, username, StringComparison.OrdinalIgnoreCase));
                if (!inLocal) HnpfMcpBridgePlugin.LogWarn("Account manifest not yet refreshed after OS creation; continuing (OS verified).");
            }
        }
        catch (Exception ex)
        {
            HnpfMcpBridgePlugin.LogWarn("Manifest post-check warning: " + ex.Message);
        }

        return new Dictionary<string, object> { ["ok"] = true, ["username"] = username, ["mode"] = "vanilla" };
    }

    private static MainMenu FindMainMenu(Hacknet.ScreenManager sman)
    {
        if (sman?.screens == null) return null;
        return sman.screens.OfType<MainMenu>().LastOrDefault(m => !m.isExiting)
            ?? sman.screensToUpdate?.OfType<MainMenu>().LastOrDefault(m => !m.isExiting);
    }

    private static OS FindLiveOsForUser(Hacknet.ScreenManager sman, string username)
    {
        if (sman == null) return null;
        var found = sman.screens?.OfType<OS>().LastOrDefault(s => !s.HasExitedAndEnded && string.Equals(s.SaveUserAccountName, username, StringComparison.Ordinal));
        if (found != null) return found;
        return sman.screensToUpdate?.OfType<OS>().LastOrDefault(s => !s.HasExitedAndEnded && string.Equals(s.SaveUserAccountName, username, StringComparison.Ordinal));
    }
}
