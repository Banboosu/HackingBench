using Hacknet;

namespace HnpfMcpBridge;

/// <summary>
/// Mission hub adapter: MissionListingServer (listing:/articles/contracts) and
/// MissionHubServer (contract: registry IDs). No reflection, no DLC boards,
/// no reloadGoalsSourceFile or internal XML paths exposed.
/// </summary>
public static class HubAdapter
{
    private sealed class ListingHandle
    {
        public MissionListingServer Board;
        public ActiveMission Mission;
    }

    private static readonly object HandleGate = new object();
    private static readonly Dictionary<string, ListingHandle> ListingHandles = new Dictionary<string, ListingHandle>(StringComparer.Ordinal);
    private static readonly Dictionary<ActiveMission, string> HandlesByMission = new Dictionary<ActiveMission, string>(ReferenceComparer<ActiveMission>.Instance);
    private static long _nextListingHandle = 1;

    public static Dictionary<string, object> Handle(OS os, Dictionary<string, object> p)
    {
        if (os?.connectedComp == null) throw new ArgumentException("Connect to a mission hub first.");
        string action = (ParamReader.Str(p, "action", "list") ?? "list").Trim().ToLowerInvariant();
        string id = ParamReader.Str(p, "id");
        int? offset = p != null && p.ContainsKey("offset") ? ParamReader.Int(p, "offset", 0) : (int?)null;
        int? limit = p != null && p.ContainsKey("limit") ? ParamReader.Int(p, "limit", 6000) : (int?)null;

        if (id != null && id.StartsWith("dhs:", StringComparison.Ordinal))
            throw new ArgumentException("DLC hub boards (dhs:) are not supported by this base-campaign benchmark adapter.");

        switch (action)
        {
            case "list": return ListBoards(os);
            case "read": return ReadBoard(os, id, offset, limit);
            case "accept": return AcceptBoard(os, id);
            default: throw new ArgumentException("Use list, read or accept.");
        }
    }

    private static Dictionary<string, object> ListBoards(OS os)
    {
        var comp = os.connectedComp;
        var listingBoards = comp.daemons?.OfType<MissionListingServer>().ToList() ?? new List<MissionListingServer>();
        var hubBoards = comp.daemons?.OfType<MissionHubServer>().ToList() ?? new List<MissionHubServer>();
        if (listingBoards.Count == 0 && hubBoards.Count == 0)
            throw new InvalidOperationException("no mission hub found on the connected computer.");

        var hubs = new List<object>();
        foreach (var board in listingBoards)
        {
            EnsureListingReachable(os, board);
            var rows = new List<object>();
            for (int i = 0; i < board.missions.Count; i++)
            {
                var m = board.missions[i];
                if (m == null || !board.hasListingFile(m.postingTitle)) continue;
                string id = RegisterListingHandle(board, m);
                rows.Add(new Dictionary<string, object>
                {
                    ["id"] = id,
                    ["title"] = m.postingTitle,
                    ["kind"] = board.missionAssigner ? "contract" : "article",
                    ["canAccept"] = CanAcceptListing(os, board),
                });
            }
            hubs.Add(new Dictionary<string, object>
            {
                ["daemon"] = "MissionListingServer",
                ["name"] = board.name,
                ["group"] = board.groupName,
                ["missions"] = rows,
            });
        }

        foreach (var board in hubBoards)
        {
            EnsureHubLoggedIn(board);
            EnsureHubSysfile(board);
            var rows = new List<object>();
            if (board.listingsFolder?.files != null)
            {
                foreach (var f in board.listingsFolder.files)
                {
                    if (f == null) continue;
                    string regId = SafeRegId(board, f);
                    if (regId == null || !board.listingMissions.TryGetValue(regId, out var m) || m == null) continue;
                    rows.Add(new Dictionary<string, object>
                    {
                        ["id"] = "contract:" + regId,
                        ["title"] = m.postingTitle,
                        ["kind"] = "contract",
                        ["canAccept"] = FlagsSatisfied(os, m) && os.currentMission == null,
                    });
                }
            }
            hubs.Add(new Dictionary<string, object>
            {
                ["daemon"] = "MissionHubServer",
                ["name"] = board.name,
                ["group"] = board.groupName,
                ["missions"] = rows,
            });
        }

        return new Dictionary<string, object> { ["ip"] = comp.ip, ["hubs"] = hubs };
    }

    private static Dictionary<string, object> ReadBoard(OS os, string id, int? offset, int? limit)
    {
        if (string.IsNullOrEmpty(id) || id.Length > 160) throw new ArgumentException("Use a listing ID returned by list.");

        if (id.StartsWith("contract:", StringComparison.Ordinal))
        {
            string regId = id.Substring(9);
            if (!IsCleanIdPart(regId)) throw new ArgumentException("Invalid contract ID; refresh hn_hub list.");
            var board = FindHubBoardWithContract(os, regId);
            EnsureHubLoggedIn(board);
            EnsureHubSysfile(board);
            ResolveContract(board, regId, out var exactFile, out var mission, out _);
            bool canAccept = FlagsSatisfied(os, mission) && os.currentMission == null;
            var page = TextPaging.Page(mission.postingBody, offset, limit, 6000, 12000);
            var result = new Dictionary<string, object>
            {
                ["id"] = "contract:" + regId,
                ["title"] = mission.postingTitle,
                ["body"] = page.Text,
                ["kind"] = "contract",
                ["canAccept"] = canAccept,
                ["totalChars"] = page.TotalChars,
            };
            if (page.NextOffset.HasValue) result["nextOffset"] = page.NextOffset.Value;
            return result;
        }

        if (id.StartsWith("listing:", StringComparison.Ordinal))
        {
            var (board, mission) = ResolveListingHandle(os, id);
            var page = TextPaging.Page(mission.postingBody, offset, limit, 6000, 12000);
            var result = new Dictionary<string, object>
            {
                ["id"] = id,
                ["title"] = mission.postingTitle,
                ["body"] = page.Text,
                ["kind"] = board.missionAssigner ? "contract" : "article",
                ["canAccept"] = board.missionAssigner && CanAcceptListing(os, board),
                ["totalChars"] = page.TotalChars,
            };
            if (page.NextOffset.HasValue) result["nextOffset"] = page.NextOffset.Value;
            return result;
        }

        throw new ArgumentException("Use a listing: or contract: ID returned by list.");
    }

    private static Dictionary<string, object> AcceptBoard(OS os, string id)
    {
        if (string.IsNullOrEmpty(id) || id.Length > 160) throw new ArgumentException("Use a listing ID returned by list.");

        if (id.StartsWith("listing:", StringComparison.Ordinal))
        {
            var (board, mission) = ResolveListingHandle(os, id);
            EnsureListingReachable(os, board);
            if (!board.missionAssigner) throw new InvalidOperationException("This is an article board. Use read, not accept.");
            if (os.currentMission != null) throw new InvalidOperationException("A mission is already active; complete it before accepting another.");
            if (!CanAcceptListing(os, board)) throw new InvalidOperationException("This contract is not available to your current faction.");

            int index = IndexOfReference(board.missions, mission);
            if (index < 0 || !ReferenceEquals(board.missions[index], mission))
                throw new ArgumentException("Unknown or stale listing ID; refresh hn_hub list.");

            AcceptListing(os, board, index);
            if (!ReferenceEquals(os.currentMission, mission)) throw new InvalidOperationException("The contract was not activated.");
            return new Dictionary<string, object> { ["ok"] = true, ["accepted"] = id, ["title"] = mission.postingTitle };
        }

        if (id.StartsWith("contract:", StringComparison.Ordinal))
        {
            string regId = id.Substring(9);
            if (!IsCleanIdPart(regId)) throw new ArgumentException("Invalid contract ID; refresh hn_hub list.");
            var board = FindHubBoardWithContract(os, regId);
            return AcceptContract(os, board, regId);
        }

        throw new ArgumentException("Use a listing: or contract: ID returned by list.");
    }

    private static Dictionary<string, object> AcceptContract(OS os, MissionHubServer board, string regId)
    {
        // Login state guard: UI reachability equivalent (past Login/Welcome with a named user).
        bool loggedInState = (board.state == MissionHubServer.HubState.Listing
                || board.state == MissionHubServer.HubState.Menu
                || board.state == MissionHubServer.HubState.ContractPreview)
            && !string.IsNullOrEmpty(board.activeUserName)
            && !string.Equals(board.activeUserName, "UNKNOWN USER", StringComparison.OrdinalIgnoreCase);
        if (!loggedInState) throw new InvalidOperationException("Log in to this board using its supplied account first.");

        EnsureHubSysfile(board);
        if (os.currentMission != null) throw new InvalidOperationException("A mission is already active; complete it before accepting another.");

        ResolveContract(board, regId, out var exactFile, out var mission, out int index);
        var reqs = mission.postingAcceptFlagRequirements;
        if (reqs != null)
            foreach (var flag in reqs)
                if (!string.IsNullOrEmpty(flag) && (os.Flags == null || !os.Flags.HasFlag(flag)))
                    throw new InvalidOperationException("This contract is locked (required flags not met).");

        if (index < 0 || index >= board.listingsFolder.files.Count || !ReferenceEquals(board.listingsFolder.files[index], exactFile))
            throw new ArgumentException("Unknown or stale contract ID; refresh hn_hub list.");

        board.acceptMission(mission, index, regId);
        board.state = MissionHubServer.HubState.Listing;
        if (!ReferenceEquals(os.currentMission, mission)) throw new InvalidOperationException("The contract was not activated.");
        return new Dictionary<string, object> { ["ok"] = true, ["accepted"] = "contract:" + regId, ["title"] = mission.postingTitle };
    }

    private static void AcceptListing(OS os, MissionListingServer board, int index)
    {
        // Mirrors MissionListingServer.draw() inline Accept branch exactly.
        var mission = board.missions[index];
        os.currentMission = mission;
        ComputerLoader.readMission(mission.reloadGoalsSourceFile);
        mission.sendEmail(os);
        mission.ActivateSuppressedStartFunctionIfPresent();
        board.removeMission(index);
        board.state = 1;
    }

    private static void EnsureListingReachable(OS os, MissionListingServer board)
    {
        if (!board.hasSysfile()) throw new InvalidOperationException("The board is offline (missing config.sys).");
        if (!board.isPublic && !os.connectedComp.userLoggedIn && board.state != 1)
            throw new InvalidOperationException("Log in to this board using its supplied account first.");
    }

    private static bool CanAcceptListing(OS os, MissionListingServer board) =>
        board.missionAssigner && os.currentMission == null && os.currentFaction != null
        && string.Equals(os.currentFaction.idName, board.groupName, StringComparison.OrdinalIgnoreCase);

    private static bool FlagsSatisfied(OS os, ActiveMission mission)
    {
        var reqs = mission?.postingAcceptFlagRequirements;
        if (reqs == null) return true;
        foreach (var flag in reqs)
            if (!string.IsNullOrEmpty(flag) && (os.Flags == null || !os.Flags.HasFlag(flag))) return false;
        return true;
    }

    private static void EnsureHubSysfile(MissionHubServer board)
    {
        if (board.root == null || board.root.searchForFile("settings.sys") == null || board.root.searchForFile("net64.sys") == null)
            throw new InvalidOperationException("The board is offline (missing settings.sys or net64.sys).");
    }

    private static void EnsureHubLoggedIn(MissionHubServer board)
    {
        bool ok = (board.state == MissionHubServer.HubState.Listing
                || board.state == MissionHubServer.HubState.Menu
                || board.state == MissionHubServer.HubState.ContractPreview)
            && !string.IsNullOrEmpty(board.activeUserName)
            && !string.Equals(board.activeUserName, "UNKNOWN USER", StringComparison.OrdinalIgnoreCase);
        if (!ok) throw new InvalidOperationException("Log in to this board using its supplied account first.");
    }

    private static MissionHubServer FindHubBoardWithContract(OS os, string regId)
    {
        var boards = os.connectedComp.daemons?.OfType<MissionHubServer>().ToList() ?? new List<MissionHubServer>();
        if (boards.Count == 0)
        {
            if (os.connectedComp.daemons != null && os.connectedComp.daemons.Count > 0)
            {
                // Connected to a non-contract board (e.g. article-only MissionListingServer).
                throw new ArgumentException("That contract board is not on this computer; refresh hn_hub list.");
            }
            throw new InvalidOperationException("no mission hub found on the connected computer.");
        }
        foreach (var b in boards)
            if (b.listingMissions != null && b.listingMissions.ContainsKey(regId)) return b;
        throw new ArgumentException("Unknown or stale contract ID; refresh hn_hub list.");
    }

    private static void ResolveContract(MissionHubServer board, string regId, out FileEntry exactFile, out ActiveMission mission, out int index)
    {
        exactFile = null;
        index = -1;
        if (board.listingsFolder?.files == null || !board.listingMissions.TryGetValue(regId, out mission) || mission == null)
            throw new ArgumentException("Unknown or stale contract ID; refresh hn_hub list.");
        for (int i = 0; i < board.listingsFolder.files.Count; i++)
        {
            var f = board.listingsFolder.files[i];
            if (f == null) continue;
            if (SafeRegId(board, f) == regId) { exactFile = f; index = i; break; }
        }
        if (exactFile == null)
            throw new ArgumentException("Unknown or stale contract ID; refresh hn_hub list.");
    }

    private static string SafeRegId(MissionHubServer board, FileEntry file)
    {
        try
        {
            var id = board.getIDStringForContractFile(file);
            return string.IsNullOrEmpty(id) ? null : id;
        }
        catch { return null; }
    }

    private static bool IsCleanIdPart(string part)
        => !string.IsNullOrEmpty(part) && part.Length <= 128
           && part.IndexOf('/') < 0 && part.IndexOf('\\') < 0 && part.IndexOf("..", StringComparison.Ordinal) < 0;

    private static string RegisterListingHandle(MissionListingServer board, ActiveMission mission)
    {
        lock (HandleGate)
        {
            if (!HandlesByMission.TryGetValue(mission, out var id))
            {
                id = "listing:" + (_nextListingHandle++).ToString(System.Globalization.CultureInfo.InvariantCulture);
                HandlesByMission[mission] = id;
            }
            ListingHandles[id] = new ListingHandle { Board = board, Mission = mission };
            return id;
        }
    }

    private static (MissionListingServer Board, ActiveMission Mission) ResolveListingHandle(OS os, string id)
    {
        ListingHandle handle = null;
        lock (HandleGate) ListingHandles.TryGetValue(id, out handle);
        if (handle?.Board == null || handle.Mission == null || !os.connectedComp.daemons.Contains(handle.Board))
            throw new ArgumentException("Unknown or stale listing ID; refresh hn_hub list.");

        var board = handle.Board;
        var mission = handle.Mission;
        int index = IndexOfReference(board.missions, mission);
        if (index < 0 || !ReferenceEquals(board.missions[index], mission) || !board.hasListingFile(mission.postingTitle))
            throw new ArgumentException("Unknown or stale listing ID; refresh hn_hub list.");
        return (board, mission);
    }

    private static int IndexOfReference(List<ActiveMission> list, ActiveMission target)
    {
        if (list == null) return -1;
        for (int i = 0; i < list.Count; i++) if (ReferenceEquals(list[i], target)) return i;
        return -1;
    }
}
