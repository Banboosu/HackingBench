using System;

namespace HnpfMcpBridge;

public sealed class TextPage
{
    public string Text { get; set; } = "";
    public int Offset { get; set; }
    public int TotalChars { get; set; }
    public int? NextOffset { get; set; }
    public bool Truncated { get; set; }
}

public static class TextPaging
{
    public static TextPage Page(string text, int? offset, int? limit, int defaultLimit = 6000, int maxLimit = 12000)
    {
        text = text ?? "";
        int total = text.Length;
        int off = Math.Max(0, Math.Min(offset ?? 0, total));
        int lim = limit ?? defaultLimit;
        if (lim < 1) lim = 1;
        if (lim > maxLimit) lim = maxLimit;

        int end = (int)Math.Min((long)total, (long)off + lim);
        if (end < total && end > off && char.IsHighSurrogate(text[end - 1]))
        {
            end--;
            if (end == off) end = Math.Min(total, end + 2);
        }

        bool truncated = end < total;
        return new TextPage
        {
            Text = text.Substring(off, end - off),
            Offset = off,
            TotalChars = total,
            NextOffset = truncated ? end : (int?)null,
            Truncated = truncated,
        };
    }
}
