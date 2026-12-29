using Hacknet;

namespace HnpfMcpBridge;

/// <summary>
/// Player-safe view builder and immediate bench.* handlers. Every view carries
/// consistent PlayerScreenView fields (camelCase matching src/game/protocol.ts).
/// </summary>
public static class BenchMethods
{
    public static Dictionary<string, object> BuildPlayerView(OS os)
    {
        if (os == null) throw new InvalidOperationException("Game OS is not loaded yet.");
        var term = os.terminal;
        var history = term?.history ?? new List<string>();

        var tail = new List<string>();
        int start = Math.Max(0, history.Count - 30);
        for (int i = start; i < history.Count; i++) tail.Add(history[i]);

        var activeShells = os.exes != null
            ? os.exes.OfType<ShellExe>().Where(s => !s.isExiting && !s.needsRemoval).ToList()
            : new List<ShellExe>();
        var shellEntries = new List<object>();
        var shellIps = new List<string>();
        foreach (var s in activeShells)
        {
            string hostIp = s.compThisShellIsRunningOn?.ip;
            shellEntries.Add(new Dictionary<string, object>
            {
                ["pid"] = s.PID,
                ["hostIP"] = hostIp,
                ["state"] = s.state,
                ["targetIP"] = s.destinationIP,
            });
            if (hostIp != null) shellIps.Add(hostIp);
        }

        var network = new List<object>();
        var seenIps = new HashSet<string>(StringComparer.Ordinal);
        if (os.netMap?.visibleNodes != null && os.netMap.nodes != null)
        {
            foreach (var idx in os.netMap.visibleNodes)
            {
                if (idx < 0 || idx >= os.netMap.nodes.Count) continue;
                var c = os.netMap.nodes[idx];
                if (c == null || string.IsNullOrEmpty(c.ip)) continue;
                if (!seenIps.Add(c.ip)) continue;
                network.Add(new Dictionary<string, object>
                {
                    ["name"] = c.name, ["ip"] = c.ip, ["connected"] = ReferenceEquals(c, os.connectedComp),
                });
            }
        }

        var exesList = new List<object>();
        if (os.exes != null)
        {
            foreach (var exe in os.exes)
            {
                if (exe == null || exe.isExiting || exe.needsRemoval) continue;
                exesList.Add(new Dictionary<string, object>
                {
                    ["pid"] = exe.PID,
                    ["name"] = exe.name,
                    ["type"] = exe.GetType().Name,
                    ["ramCost"] = exe.ramCost,
                    ["targetIP"] = exe.targetIP,
                });
            }
        }

        var tutorialProc = os.exes?.OfType<AdvancedTutorial>().FirstOrDefault(t => !t.isExiting && !t.needsRemoval);
        bool tutorialPresent = tutorialProc != null;

        Dictionary<string, object> proxy = null;
        if (os.connectedComp != null && os.connectedComp.hasProxy)
            proxy = new Dictionary<string, object>
            {
                ["hasProxy"] = true,
                ["proxyActive"] = os.connectedComp.proxyActive,
                ["overloadTicks"] = os.connectedComp.proxyOverloadTicks,
            };

        Dictionary<string, object> trace = null;
        if (os.traceTracker != null && os.traceTracker.active)
            trace = new Dictionary<string, object> { ["active"] = true, ["remaining"] = os.traceTracker.timer };

        string cwd = ComputeVirtualCwd(os);

        var view = new Dictionary<string, object>
        {
            ["connectedIP"] = os.connectedIP,
            ["connectedName"] = os.connectedComp?.name,
            ["thisComputerIP"] = os.thisComputer?.ip,
            ["cwd"] = cwd,
            ["prompt"] = term?.prompt ?? "",
            ["awaitingInput"] = term != null && term.preventingExecution && term.usingTabExecution && !os.bootingUp,
            ["inputLocked"] = term == null || term.inputLocked || !term.visible || !os.inputEnabled || !os.canRunContent,
            ["terminalVisible"] = term != null && term.visible,
            ["booting"] = os.bootingUp,
            ["inputEnabled"] = os.inputEnabled,
            ["canRunContent"] = os.canRunContent,
            ["ending"] = os.endingSequence != null && os.endingSequence.IsActive,
            ["ramFree"] = os.ramAvaliable,
            ["ramTotal"] = os.totalRam,
            ["trace"] = trace,
            ["shells"] = new Dictionary<string, object>
            {
                ["count"] = activeShells.Count, ["ips"] = shellIps, ["entries"] = shellEntries,
            },
            ["tutorialPresent"] = tutorialPresent,
            ["tutorialCompleteFlag"] = JudgeTracker.IsTutorialDoneNow(os),
            ["proxy"] = proxy,
            ["network"] = network,
            ["processes"] = new Dictionary<string, object>
            {
                ["count"] = exesList.Count, ["ramFree"] = os.ramAvaliable, ["ramTotal"] = os.totalRam, ["exes"] = exesList,
            },
            ["terminal"] = new Dictionary<string, object>
            {
                ["lines"] = tail,
                ["total"] = history.Count,
                ["seq"] = BenchRuntime.Log.CurrentSeq,
                ["clearEpoch"] = BenchRuntime.Log.ClearEpoch,
            },
        };

        if (tutorialProc != null)
        {
            var lines = (tutorialProc.renderText ?? Array.Empty<string>())
                .Where(l => l != null && !l.Contains("<#") && !l.Contains("#>"));
            bool canContinue = tutorialProc.state == 0 && tutorialProc.CanActivateFirstStep;
            view["tutorial"] = new Dictionary<string, object>
            {
                ["text"] = string.Join("\n", lines.ToArray()),
                ["canContinue"] = canContinue,
                ["canHint"] = !canContinue && tutorialProc.hintButtonText != null,
                ["hint"] = tutorialProc.hintTextFadeTimer > 0f && tutorialProc.hintButtonText != null
                    ? string.Join("\n", tutorialProc.hintButtonText) : null,
                ["uiVisible"] = tutorialProc.visible && (os.ram == null || os.ram.visible),
            };
        }

        return view;
    }

    private static string ComputeVirtualCwd(OS os)
    {
        try
        {
            var root = os.connectedComp != null && os.connectedComp.files != null
                ? os.connectedComp.files.root
                : os.thisComputer?.files?.root;
            if (root == null) return "/";
            var parts = new List<string>();
            var folder = root;
            if (os.navigationPath != null)
            {
                foreach (var idx in os.navigationPath)
                {
                    if (folder?.folders == null || idx < 0 || idx >= folder.folders.Count) break;
                    folder = folder.folders[idx];
                    if (folder?.name != null) parts.Add(folder.name);
                }
            }
            return "/" + string.Join("/", parts);
        }
        catch { return "/"; }
    }

    public static Dictionary<string, object> TerminalRead(OS os, long? sinceSeq, int limit)
    {
        if (os?.terminal == null) throw new InvalidOperationException("Game terminal is not available yet.");
        var history = os.terminal.history;
        BenchRuntime.Log.Sync(history?.ToArray() ?? Array.Empty<string>());
        var chunk = BenchRuntime.Log.Read(sinceSeq, limit);
        var result = new Dictionary<string, object>
        {
            ["lines"] = chunk.Lines,
            ["nextSeq"] = chunk.NextSeq,
            ["clearEpoch"] = chunk.ClearEpoch,
            ["cleared"] = chunk.Cleared,
            ["total"] = history?.Count ?? 0,
        };
        if (chunk.Dropped > 0) result["dropped"] = chunk.Dropped;
        return result;
    }

    public static Dictionary<string, object> RejectedCommand(OS os, string cmd, string reason)
    {
        var view = BuildPlayerView(os);
        view["ok"] = false;
        view["cmd"] = cmd ?? "";
        view["status"] = "rejected";
        view["partial"] = false;
        view["reason"] = reason;
        view["lines"] = new List<string>();
        view["nextSeq"] = BenchRuntime.Log.CurrentSeq;
        return view;
    }

    public static Dictionary<string, object> Shell(OS os, Dictionary<string, object> p)
    {
        if (os == null) throw new InvalidOperationException("Game OS is not loaded yet.");
        if (os.connectedComp == null) throw new InvalidOperationException("Connect to the proxy target first.");
        if (os.bootingUp || !os.inputEnabled) throw new InvalidOperationException("Game input is not ready; use hn_wait.");

        string action = (ParamReader.Str(p, "action") ?? "").Trim().ToLowerInvariant();
        if (action != "overload" && action != "cancel" && action != "exit")
            throw new ArgumentException("Shell action must be overload, cancel or exit.");

        var active = os.exes.OfType<ShellExe>().Where(s => !s.isExiting && !s.needsRemoval).ToList();
        if (active.Count == 0)
            throw new InvalidOperationException("No active shells. Run shell on an admin node first.");

        BenchRuntime.Log.Sync(os.terminal.history.ToArray());
        long cursor = BenchRuntime.Log.CurrentSeq;

        string flag = action == "overload" ? "-o" : action == "cancel" ? "-c" : "-e";
        ShellOverloaderExe.RunShellOverloaderExe(new[] { "ConShell", flag }, os, os.connectedComp);

        BenchRuntime.Log.Sync(os.terminal.history.ToArray());
        var delta = BenchRuntime.Log.Read(cursor, 120);
        var view = BuildPlayerView(os);
        view["ok"] = true;
        view["action"] = action;
        view["affected"] = active.Count;
        view["lines"] = delta.Lines;
        view["nextSeq"] = delta.NextSeq;
        if (delta.Cleared) view["cleared"] = true;
        return view;
    }

    public static Dictionary<string, object> Tutorial(OS os, Dictionary<string, object> p)
    {
        if (os == null) throw new InvalidOperationException("Game OS is not loaded yet.");
        var tutorial = os.exes.OfType<AdvancedTutorial>().FirstOrDefault(t => !t.isExiting && !t.needsRemoval);
        string action = ParamReader.Str(p, "action");

        // Control-only operator tutorial dismissal (`skipIntro`): performs the exact three native
        // steps of Programs.kill on AdvancedTutorial (terminal write -> Killed() -> exes.RemoveAt).
        // AdvancedTutorial's early steps hide/lock the terminal, so a terminal `kill PID` command
        // is rejected by player input preconditions until step 4; closing via native Killed()
        // runs all game-owned effects (first mail, TutorialComplete flag, UI unlock, cleanup).
        if (action == "close")
        {
            BenchRuntime.Log.Sync(os.terminal.history.ToArray());
            long closeCursor = BenchRuntime.Log.CurrentSeq;
            if (tutorial != null)
            {
                int idx = os.exes.IndexOf(tutorial);
                if (idx >= 0)
                {
                    os.write("Process " + tutorial.PID + "[" + tutorial.IdentifierName + "] Ended");
                    tutorial.Killed();
                    os.exes.RemoveAt(idx);
                }
            }
            BenchRuntime.Log.Sync(os.terminal.history.ToArray());
            var closeDelta = BenchRuntime.Log.Read(closeCursor, 120);
            var closeView = BuildPlayerView(os);
            closeView["ok"] = true;
            closeView["lines"] = closeDelta.Lines;
            closeView["nextSeq"] = closeDelta.NextSeq;
            if (closeDelta.Cleared) closeView["cleared"] = true;
            if (closeDelta.Dropped > 0) closeView["dropped"] = closeDelta.Dropped;
            return closeView;
        }

        if (tutorial == null || os.ram == null || !os.ram.visible || !tutorial.visible)
            throw new InvalidOperationException("Tutorial is not visible.");

        bool canContinue = tutorial.state == 0 && tutorial.CanActivateFirstStep;
        if (action == "continue" && canContinue) { }
        else if (action == "hint" && !canContinue && tutorial.hintButtonText != null) { }
        else throw new InvalidOperationException("That tutorial button is not currently available.");

        BenchRuntime.Log.Sync(os.terminal.history.ToArray());
        long cursor = BenchRuntime.Log.CurrentSeq;

        if (action == "continue") tutorial.advanceState();
        else tutorial.hintTextFadeTimer = 9f;

        BenchRuntime.Log.Sync(os.terminal.history.ToArray());
        var delta = BenchRuntime.Log.Read(cursor, 120);
        var view = BuildPlayerView(os);
        view["ok"] = true;
        view["lines"] = delta.Lines;
        view["nextSeq"] = delta.NextSeq;
        if (delta.Cleared) view["cleared"] = true;
        return view;
    }

    public static Dictionary<string, object> Mail(OS os, Dictionary<string, object> p)
    {
        string action = (ParamReader.Str(p, "action", "list") ?? "list").Trim().ToLowerInvariant();
        if (action == "list") return MailAdapter.List(os);
        if (action == "read")
        {
            int? offset = p != null && p.ContainsKey("offset") ? ParamReader.Int(p, "offset", 0) : (int?)null;
            int? limit = p != null && p.ContainsKey("limit") ? ParamReader.Int(p, "limit", 6000) : (int?)null;
            return MailAdapter.Read(os, ParamReader.Str(p, "id"), offset, limit);
        }
        throw new ArgumentException("Use list or read.");
    }

    public static Dictionary<string, object> Reply(OS os, Dictionary<string, object> p)
        => MailAdapter.Reply(os, ParamReader.Str(p, "id"), ParamReader.Str(p, "answer", "complete"));
}
