using System;
using System.Collections.Generic;
using System.Globalization;

namespace HnpfMcpBridge;

/// <summary>
/// Pure server-side command validation mirroring the benchmark safety policy.
/// Operates on a single virtual-terminal command line, never a host shell.
/// </summary>
public static class CommandPolicy
{
    private static readonly HashSet<string> Blocked = new HashSet<string>(StringComparer.Ordinal)
    {
        "mcp",
        "loadmission",
        "loadactions",
        "dscan",
        "debug",
        "sudo",
        "execute",
        "quit",
        "fasthack",
        "revealall",
        "getstring",
        "setflag",
        "clearflag",
        "set_flag",
        "clear_flag",
        "addflag",
        "removeflag",
        "takeadmin",
        "take_admin",
        "firsttimeinitdswhupwnemfdsiuoewnmdsmffdjsklanfeebfjkalnbmsdakj",
    };

    /// <summary>Returns null when valid, else "invalid_command" or "blocked_command".</summary>
    public static string Validate(string input, out string normalized)
    {
        normalized = null;
        if (input == null || input.Length < 1 || input.Length > 256) return "invalid_command";
        foreach (var ch in input)
        {
            if (char.IsControl(ch) || (char.IsWhiteSpace(ch) && ch != ' ') || char.GetUnicodeCategory(ch) == UnicodeCategory.Format)
                return "invalid_command";
        }
        if (input.IndexOf('\\') >= 0) return "invalid_command";

        var trimmed = input.Trim();
        if (trimmed.Length == 0) return "invalid_command";
        var tokens = trimmed.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
        if (tokens.Length == 0) return "invalid_command";
        var first = tokens[0].ToLowerInvariant();
        if (first.Contains('/') || first.Contains('\\')) return "invalid_command";

        var baseName = first.EndsWith(".exe", StringComparison.Ordinal) ? first.Substring(0, first.Length - 4) : first;
        if (Blocked.Contains(first) || Blocked.Contains(baseName)) return "blocked_command";

        normalized = trimmed;
        return null;
    }
}
