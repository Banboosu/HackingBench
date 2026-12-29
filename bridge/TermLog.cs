using System;
using System.Collections.Generic;

namespace HnpfMcpBridge;

public sealed class TermLogChunk
{
    public List<string> Lines { get; set; } = new List<string>();
    public long NextSeq { get; set; }
    public long ClearEpoch { get; set; }
    public bool Cleared { get; set; }
    public int Dropped { get; set; }
    public int Total { get; set; }
}

/// <summary>
/// Sequenced terminal ring buffer fed by main-thread snapshots of Terminal.history.
/// Pure logic: takes string[] snapshots so it can be tested without Hacknet types.
/// </summary>
public sealed class TermLog
{
    public const int Capacity = 2000;

    private readonly Queue<KeyValuePair<long, string>> _ring = new Queue<KeyValuePair<long, string>>();
    private long _nextSeq = 1;
    private long _clearEpoch = 1;
    private long _epochStartSeq = 1;
    private string[] _prev;
    private bool _forceClear;
    private int _lastRawCount;

    public long CurrentSeq => _nextSeq - 1;
    public long ClearEpoch => _clearEpoch;
    public long EpochStartSeq => _epochStartSeq;

    public void NotifyReset()
    {
        _forceClear = true;
    }

    public void Sync(string[] history)
    {
        var cur = history ?? Array.Empty<string>();
        _lastRawCount = cur.Length;

        var prefix = _prev == null ? 0 : CommonPrefix(_prev, cur);
        bool reset = _forceClear || _prev == null
            || cur.Length < _prev.Length - 20
            || (cur.Length < _prev.Length && prefix == cur.Length);

        if (reset)
        {
            bool initialPopulate = _prev == null && !_forceClear;
            if (!initialPopulate)
            {
                _clearEpoch++;
                _epochStartSeq = _nextSeq;
            }
            _ring.Clear();
            _forceClear = false;
            for (int i = 0; i < cur.Length; i++) Append(cur[i]);
            _prev = (string[])cur.Clone();
            return;
        }

        int suffix = 0;
        int maxSuffix = Math.Min(_prev.Length - prefix, cur.Length - prefix);
        while (suffix < maxSuffix && _prev[_prev.Length - 1 - suffix] == cur[cur.Length - 1 - suffix])
            suffix++;

        int changedEnd = cur.Length - suffix;
        for (int i = prefix; i < changedEnd; i++) Append(cur[i]);
        _prev = (string[])cur.Clone();
    }

    private static int CommonPrefix(string[] a, string[] b)
    {
        int n = Math.Min(a.Length, b.Length);
        int i = 0;
        while (i < n && a[i] == b[i]) i++;
        return i;
    }

    private void Append(string text)
    {
        _ring.Enqueue(new KeyValuePair<long, string>(_nextSeq, text ?? ""));
        _nextSeq++;
        while (_ring.Count > Capacity) _ring.Dequeue();
    }

    /// <summary>
    /// Cursor read since a positive seq, or tail snapshot of latest rows when sinceSeq is null/&lt;=0.
    /// </summary>
    public TermLogChunk Read(long? sinceSeq, int limit)
    {
        var result = new TermLogChunk
        {
            ClearEpoch = _clearEpoch,
            Total = _lastRawCount,
        };
        if (limit <= 0) limit = 120;
        if (limit > 500) limit = 500;

        var snapshot = _ring.ToArray();
        if (!sinceSeq.HasValue || sinceSeq.Value <= 0)
        {
            int take = Math.Min(limit, snapshot.Length);
            for (int i = snapshot.Length - take; i < snapshot.Length; i++) result.Lines.Add(snapshot[i].Value);
            result.NextSeq = CurrentSeq;
            result.Cleared = false;
            return result;
        }

        long cursor = sinceSeq.Value;
        result.Cleared = cursor < _epochStartSeq;

        var matching = new List<KeyValuePair<long, string>>();
        foreach (var kv in snapshot)
            if (kv.Key > cursor) matching.Add(kv);

        int omittedByLimit = Math.Max(0, matching.Count - limit);
        int omittedByOverflow = 0;
        if (!result.Cleared && snapshot.Length > 0)
        {
            long firstSeqInRing = snapshot[0].Key;
            if (cursor < firstSeqInRing - 1)
                omittedByOverflow = (int)Math.Min(int.MaxValue, firstSeqInRing - 1 - cursor);
        }

        int takeCount = Math.Min(limit, matching.Count);
        int start = matching.Count - takeCount;
        for (int i = start; i < matching.Count; i++) result.Lines.Add(matching[i].Value);
        result.Dropped = omittedByLimit + omittedByOverflow;
        result.NextSeq = result.Lines.Count > 0 && takeCount > 0 ? matching[matching.Count - 1].Key : CurrentSeq;
        return result;
    }
}
