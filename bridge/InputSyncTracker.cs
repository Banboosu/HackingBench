using System;
using System.Collections.Generic;
using System.Diagnostics;

namespace HnpfMcpBridge;

/// <summary>
/// Pure input-polling handshake tracker. Records consecutive calls per thread
/// returning the same runCommands count. A consumer thread blocked in
/// `while (commandsRun() == num)` for the current count has provably executed
/// its local `num = commandsRun()` capture and loop test once count >= 3 and the
/// sample is fresh (active poller calling every 4–16ms). Stale samples from
/// finished threads never satisfy readiness. Main-thread queries must read
/// runCommands.Count directly (never call commandsRun()).
/// </summary>
public sealed class InputSyncTracker
{
    private sealed class ThreadSample
    {
        public int LastValue;
        public int Consecutive;
        public long LastTickMs;
    }

    private readonly object _gate = new object();
    private readonly Dictionary<int, ThreadSample> _samples = new Dictionary<int, ThreadSample>();
    private readonly int _minConsecutive;
    private readonly long _freshWindowMs;
    private readonly long _retentionMs;
    private readonly Func<long> _clock;
    private long _lastPruneMs;

    public InputSyncTracker(
        int minConsecutive = 3,
        long freshWindowMs = 200,
        Func<long> clock = null,
        long retentionMs = 60000)
    {
        _minConsecutive = Math.Max(1, minConsecutive);
        _freshWindowMs = Math.Max(1, freshWindowMs);
        _retentionMs = Math.Max(_freshWindowMs, retentionMs);
        _clock = clock ?? DefaultClockMs;
    }

    private static long DefaultClockMs() => Stopwatch.GetTimestamp() * 1000L / Stopwatch.Frequency;

    public void RecordCall(int threadId, int returnedCount, long? tickMs = null)
    {
        long now = tickMs ?? _clock();
        lock (_gate)
        {
            PruneIfNeeded(now);
            if (_samples.TryGetValue(threadId, out var sample))
            {
                if (sample.LastValue == returnedCount)
                    sample.Consecutive++;
                else
                {
                    sample.LastValue = returnedCount;
                    sample.Consecutive = 1;
                }
                sample.LastTickMs = now;
            }
            else
            {
                _samples[threadId] = new ThreadSample { LastValue = returnedCount, Consecutive = 1, LastTickMs = now };
            }
        }
    }

    public int ConsecutiveCount(int threadId, int returnedCount, long? tickMs = null)
    {
        long now = tickMs ?? _clock();
        lock (_gate)
        {
            return _samples.TryGetValue(threadId, out var sample)
                && sample.LastValue == returnedCount
                && (now - sample.LastTickMs) <= _freshWindowMs
                ? sample.Consecutive
                : 0;
        }
    }

    public bool IsPollingReady(int currentCount, long? tickMs = null)
    {
        long now = tickMs ?? _clock();
        lock (_gate)
        {
            PruneIfNeeded(now);
            foreach (var sample in _samples.Values)
                if (sample.LastValue == currentCount
                    && sample.Consecutive >= _minConsecutive
                    && (now - sample.LastTickMs) <= _freshWindowMs)
                    return true;
            return false;
        }
    }

    private void PruneIfNeeded(long now)
    {
        if (now - _lastPruneMs < 2000 && _samples.Count < 512) return;
        _lastPruneMs = now;
        var stale = new List<int>();
        foreach (var kv in _samples)
            if (now - kv.Value.LastTickMs > _retentionMs) stale.Add(kv.Key);
        foreach (var key in stale) _samples.Remove(key);

        // Hard cap: evict oldest samples so long multi-hour sessions never grow unbounded.
        while (_samples.Count > 1024)
        {
            int oldestKey = -1;
            long oldestTick = long.MaxValue;
            foreach (var kv in _samples)
                if (kv.Value.LastTickMs < oldestTick) { oldestTick = kv.Value.LastTickMs; oldestKey = kv.Key; }
            if (oldestKey < 0) break;
            _samples.Remove(oldestKey);
        }
    }

    public void Reset()
    {
        lock (_gate) _samples.Clear();
    }
}
