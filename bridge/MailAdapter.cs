using Hacknet;

namespace HnpfMcpBridge;

/// <summary>
/// Player inbox mail adapter with stable bridge-owned handles (never array indices),
/// clean body/attachment parsing, native attemptCompleteMission reply flow and
/// zero reloadGoalsSourceFile leakage.
/// </summary>
public static class MailAdapter
{
    private static readonly object HandleGate = new object();
    private static readonly Dictionary<FileEntry, string> HandlesByEntry = new Dictionary<FileEntry, string>(ReferenceComparer<FileEntry>.Instance);
    private static readonly Dictionary<string, FileEntry> EntriesByHandle = new Dictionary<string, FileEntry>(StringComparer.Ordinal);
    private static long _nextHandle = 1;

    private static MailServer GetMailServer(OS os)
        => os?.netMap?.mailServer?.daemons?.OfType<MailServer>().FirstOrDefault();

    public static Folder TryGetPlayerInbox(OS os)
    {
        try
        {
            if (os == null || string.IsNullOrEmpty(os.SaveUserAccountName)) return null;
            var server = GetMailServer(os);
            if (server == null) return null;
            var accounts = server.accounts;
            Folder user = null;
            if (accounts?.folders != null)
                user = accounts.folders.FirstOrDefault(f => f != null && string.Equals(f.name, os.SaveUserAccountName, StringComparison.OrdinalIgnoreCase));
            var inbox = user?.folders?.FirstOrDefault(f => f != null && string.Equals(f.name, "inbox", StringComparison.OrdinalIgnoreCase));
            if (inbox == null && server.userFolder?.folders != null)
                inbox = server.userFolder.folders.FirstOrDefault(f => f != null && string.Equals(f.name, "inbox", StringComparison.OrdinalIgnoreCase));
            return inbox;
        }
        catch
        {
            return null;
        }
    }

    private static Folder RequireInbox(OS os)
    {
        if (os == null) throw new InvalidOperationException("Game OS is not loaded yet.");
        var inbox = TryGetPlayerInbox(os);
        if (inbox == null) throw new InvalidOperationException("Player inbox is not ready. Use hn_screen or progress through the tutorial.");
        return inbox;
    }

    private static string HandleFor(FileEntry entry)
    {
        lock (HandleGate)
        {
            if (HandlesByEntry.TryGetValue(entry, out var existing)) return existing;
            string handle = "m" + (_nextHandle++).ToString(System.Globalization.CultureInfo.InvariantCulture);
            HandlesByEntry[entry] = handle;
            EntriesByHandle[handle] = entry;
            return handle;
        }
    }

    private static FileEntry ResolveEntry(Folder inbox, string id)
    {
        if (string.IsNullOrEmpty(id)) throw new ArgumentException("stale mail ID; refresh hn_mail list.");
        FileEntry entry = null;
        lock (HandleGate) EntriesByHandle.TryGetValue(id, out entry);
        if (entry == null || inbox.files == null || !inbox.files.Any(x => ReferenceEquals(x, entry)))
            throw new ArgumentException("stale mail ID; refresh hn_mail list.");
        return entry;
    }

    public static Dictionary<string, object> List(OS os)
    {
        var inbox = RequireInbox(os);
        var mails = new List<object>();
        foreach (var file in inbox.files)
        {
            if (file == null) continue;
            if (mails.Count >= 60) break;
            var parts = MailParser.SplitParts(file.data);
            mails.Add(new Dictionary<string, object>
            {
                ["id"] = HandleFor(file),
                ["subject"] = MailParser.Subject(parts, file.name),
                ["sender"] = MailParser.Sender(parts),
                ["unread"] = MailParser.IsUnread(parts),
            });
        }
        return new Dictionary<string, object> { ["ok"] = true, ["mails"] = mails };
    }

    public static Dictionary<string, object> Read(OS os, string id, int? offset, int? limit)
    {
        var inbox = RequireInbox(os);
        var mail = ResolveEntry(inbox, id);
        var parts = MailParser.SplitParts(mail.data);
        string subject = MailParser.Subject(parts, mail.name);
        string sender = MailParser.Sender(parts);
        string body = MailParser.Body(parts);
        var attachments = MailParser.ParseAttachments(parts.Length > 4 ? parts.Skip(4) : null);
        var page = TextPaging.Page(body, offset, limit, 6000, 12000);

        if (parts.Length > 0 && parts[0] != "1")
        {
            parts[0] = "1";
            mail.data = string.Join(MailParser.Delimiter, parts);
        }

        var result = new Dictionary<string, object>
        {
            ["ok"] = true,
            ["id"] = id,
            ["subject"] = subject,
            ["sender"] = sender,
            ["body"] = page.Text,
            ["attachments"] = attachments,
            ["offset"] = page.Offset,
            ["totalChars"] = page.TotalChars,
            ["truncated"] = page.Truncated,
        };
        if (page.NextOffset.HasValue) result["nextOffset"] = page.NextOffset.Value;
        return result;
    }

    public static Dictionary<string, object> Reply(OS os, string id, string answer)
    {
        var inbox = RequireInbox(os);
        var mail = ResolveEntry(inbox, id);
        var server = GetMailServer(os);
        if (server == null) throw new InvalidOperationException("Mail server daemon is unavailable.");

        var parts = MailParser.SplitParts(mail.data);
        string subject = MailParser.Subject(parts, mail.name);
        string sender = MailParser.Sender(parts);
        var replyLines = MailParser.ReplyLines(answer ?? "complete");

        server.emailData = parts;
        if (server.emailReplyStrings != null)
        {
            server.emailReplyStrings.Clear();
            server.emailReplyStrings.AddRange(replyLines);
        }
        else
        {
            server.emailReplyStrings = new List<string>(replyLines);
        }

        var candidates = new List<ActiveMission>();
        var seen = new HashSet<ActiveMission>(ReferenceComparer<ActiveMission>.Instance);
        if (os.currentMission != null && seen.Add(os.currentMission)) candidates.Add(os.currentMission);
        if (os.branchMissions != null)
            foreach (var m in os.branchMissions)
                if (m != null && seen.Add(m)) candidates.Add(m);

        var beforeCurrent = os.currentMission;
        foreach (var candidate in candidates.ToList())
        {
            try
            {
                bool done = server.attemptCompleteMission(candidate);
                if (done || candidate.hasFinished)
                    return new Dictionary<string, object>
                    {
                        ["ok"] = true, ["completed"] = true, ["id"] = id,
                        ["subject"] = subject, ["sender"] = sender, ["message"] = "Reply accepted.",
                    };
            }
            catch (Exception ex)
            {
                if (!ReferenceEquals(beforeCurrent, os.currentMission) || candidate.hasFinished)
                    return new Dictionary<string, object>
                    {
                        ["ok"] = true, ["completed"] = true, ["id"] = id,
                        ["subject"] = subject, ["sender"] = sender,
                        ["message"] = "Reply accepted (post-completion side effect warning).",
                    };
                return new Dictionary<string, object>
                {
                    ["ok"] = false, ["completed"] = false, ["id"] = id,
                    ["subject"] = subject, ["sender"] = sender,
                    ["reason"] = "submit_error",
                    ["message"] = "Reply submission failed: " + ex.Message,
                    ["partialSideEffectsPossible"] = true,
                };
            }
        }

        return new Dictionary<string, object>
        {
            ["ok"] = false, ["completed"] = false, ["id"] = id,
            ["subject"] = subject, ["sender"] = sender,
            ["reason"] = "not_accepted",
            ["message"] = "Reply not accepted. Check the email instructions and your work.",
        };
    }
}
