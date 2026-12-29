using System;
using System.Collections.Generic;

namespace HnpfMcpBridge;

/// <summary>
/// Pure Hacknet mail string parsing (parts layout + #%# attachments). No game types.
/// </summary>
public static class MailParser
{
    public const string Delimiter = "@*&^#%@)_!_)*#^@!&*)(#^&\n";

    private static readonly string[] AttachmentSep = { "#%#" };
    private static readonly string[] LineSep = { "\n" };

    public static string[] SplitParts(string data)
    {
        return (data ?? "").Split(new[] { Delimiter }, StringSplitOptions.None);
    }

    public static string Body(string[] parts) => parts != null && parts.Length > 3 ? parts[3] : "";
    public static string Subject(string[] parts, string fallback) => parts != null && parts.Length > 2 ? parts[2] : (fallback ?? "");
    public static string Sender(string[] parts) => parts != null && parts.Length > 1 && parts[1] != null ? parts[1].Trim() : "";
    public static bool IsUnread(string[] parts) => parts != null && parts.Length > 0 && parts[0] == "0";

    public static List<Dictionary<string, object>> ParseAttachments(IEnumerable<string> attachmentDefs)
    {
        var list = new List<Dictionary<string, object>>();
        if (attachmentDefs == null) return list;
        foreach (var raw in attachmentDefs)
        {
            if (string.IsNullOrEmpty(raw)) continue;
            var seg = raw.Split(AttachmentSep, StringSplitOptions.None);
            if (seg[0] == "link" && seg.Length == 3 && seg[1].Length > 0 && seg[2].Length > 0)
            {
                list.Add(new Dictionary<string, object>
                {
                    ["type"] = "link", ["label"] = seg[1], ["ip"] = seg[2],
                });
            }
            else if (seg[0] == "account" && seg.Length == 5
                && seg[1].Length > 0 && seg[2].Length > 0 && seg[3].Length > 0 && seg[4].Length > 0)
            {
                list.Add(new Dictionary<string, object>
                {
                    ["type"] = "account", ["label"] = seg[1], ["ip"] = seg[2],
                    ["username"] = seg[3], ["password"] = seg[4],
                });
            }
            else if (seg[0] == "note" && seg.Length >= 3 && seg[1].Length > 0)
            {
                list.Add(new Dictionary<string, object>
                {
                    ["type"] = "note", ["title"] = seg[1],
                    ["text"] = string.Join("#%#", seg, 2, seg.Length - 2),
                });
            }
            else
            {
                list.Add(new Dictionary<string, object> { ["type"] = "other", ["raw"] = raw });
            }
        }
        return list;
    }

    public static List<string> ReplyLines(string answer)
    {
        var text = answer ?? "";
        var lines = new List<string>();
        foreach (var rawLine in text.Split(LineSep, StringSplitOptions.None))
        {
            var line = rawLine.TrimEnd('\r').Trim();
            if (line.Length > 0) lines.Add(line);
        }
        if (lines.Count == 0) lines.Add(text.Trim().Length > 0 ? text.Trim() : "complete");
        return lines;
    }
}
