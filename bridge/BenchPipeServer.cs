using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

namespace HnpfMcpBridge;

public static class BridgeAcl
{
    private static readonly HashSet<string> PlayerMethods = new HashSet<string>(StringComparer.Ordinal)
    {
        "bench.screen",
        "bench.command",
        "bench.terminal",
        "bench.input",
        "bench.shell",
        "bench.tutorial",
        "bench.mail",
        "bench.reply",
        "bench.hub",
        "bench.capture",
    };

    private static readonly HashSet<string> ControlOnlyMethods = new HashSet<string>(StringComparer.Ordinal)
    {
        "menu.status",
        "menu.start_vanilla",
        "bench.judge",
    };

    public static bool IsAllowed(string role, string method)
    {
        if (string.IsNullOrEmpty(role) || string.IsNullOrEmpty(method)) return false;
        if (PlayerMethods.Contains(method)) return true;
        return role == "control" && ControlOnlyMethods.Contains(method);
    }
}

public sealed class QueuedRequest
{
    public RpcRequest Request;
    public BenchPipeServer.BenchPipeClient Client;
    public long Id => Request.Id;
    public long ExpiresAt => Request.ExpiresAt;
    public Dictionary<string, object> Params => Request.Params;
}

public sealed class BenchPipeServer
{
    private const int MaxClients = 32;
    private const int MaxOutstandingPerClient = 32;

    private readonly string _pipeName;
    private readonly string _playerToken;
    private readonly string _controlToken;
    private readonly ConcurrentDictionary<BenchPipeClient, byte> _clients = new ConcurrentDictionary<BenchPipeClient, byte>();
    private readonly ConcurrentQueue<QueuedRequest> _inbox = new ConcurrentQueue<QueuedRequest>();
    private volatile bool _stopped;

    public BenchPipeServer(string pipeName, string playerToken, string controlToken)
    {
        _pipeName = string.IsNullOrWhiteSpace(pipeName) ? "hnpf-bench-bridge" : pipeName;
        _playerToken = playerToken ?? "";
        _controlToken = controlToken ?? "";
    }

    public string PlayerToken => _playerToken;
    public string ControlToken => _controlToken;

    public bool HasValidTokens()
        => _playerToken.Length > 0 && _controlToken.Length > 0
           && !string.Equals(_playerToken, _controlToken, StringComparison.Ordinal);

    public void Start()
    {
        // Dedicated OS threads for pipe accept/read/write: never depend on the Mono
        // ThreadPool (pipe IO on Mono wraps blocking reads in ThreadPool work items;
        // ThreadPool starvation/stall silently wedges all responses while TCP stays open).
        var t = new Thread(ListenLoop) { IsBackground = true, Name = "HnpfBridge.Listen" };
        t.Start();
    }

    public void Stop()
    {
        _stopped = true;
        foreach (var c in _clients.Keys) { try { c.Close(); } catch { } }
        _clients.Clear();
    }

    public bool TryDequeue(out QueuedRequest request) => _inbox.TryDequeue(out request);

    internal void RemoveClient(BenchPipeClient client) => _clients.TryRemove(client, out _);

    public void Complete(QueuedRequest q, object result)
    {
        if (q == null) return;
        try
        {
            string line = RpcResponse.Ok(q.Id, result).ToJsonLine();
            q.Client.CacheLine(q.Id, line);
            q.Client.Send(line);
        }
        catch (Exception ex)
        {
            HnpfMcpBridgePlugin.LogWarn("Complete serialize/send error: " + ex.Message);
        }
        finally { q.Client.CompleteOne(); }
    }

    public void Fail(QueuedRequest q, int code, string message)
    {
        if (q == null) return;
        try
        {
            string line = RpcResponse.Fail(q.Id, code, message ?? "error").ToJsonLine();
            q.Client.CacheLine(q.Id, line);
            q.Client.Send(line);
        }
        catch (Exception ex)
        {
            HnpfMcpBridgePlugin.LogWarn("Fail serialize/send error: " + ex.Message);
        }
        finally { q.Client.CompleteOne(); }
    }

    public void Drop(QueuedRequest q)
    {
        q?.Client.CompleteOne();
    }

    private void ListenLoop()
    {
        while (!_stopped)
        {
            NamedPipeServerStream pipe = null;
            try
            {
                pipe = CreatePipe();
                pipe.WaitForConnection();
                if (_stopped) { pipe.Dispose(); break; }
                if (_clients.Count >= MaxClients)
                {
                    try { pipe.Dispose(); } catch { }
                    continue;
                }
                var client = new BenchPipeClient(this, pipe);
                _clients.TryAdd(client, 0);
                client.StartThreads();
            }
            catch (Exception ex)
            {
                try { pipe?.Dispose(); } catch { }
                if (_stopped) break;
                HnpfMcpBridgePlugin.LogWarn("Pipe listen error: " + ex.Message);
                try { Thread.Sleep(500); } catch { }
            }
        }
    }

    private NamedPipeServerStream CreatePipe()
    {
        var security = TryBuildPipeSecurity();
        if (security != null)
        {
            try
            {
                return new NamedPipeServerStream(_pipeName, PipeDirection.InOut, MaxClients,
                    PipeTransmissionMode.Byte, PipeOptions.None, 64 * 1024, 256 * 1024, security);
            }
            catch (Exception ex) { HnpfMcpBridgePlugin.LogWarn("Pipe ACL fallback: " + ex.Message); }
        }
        return new NamedPipeServerStream(_pipeName, PipeDirection.InOut, MaxClients,
            PipeTransmissionMode.Byte, PipeOptions.None, 64 * 1024, 256 * 1024);
    }

    private static PipeSecurity TryBuildPipeSecurity()
    {
        try
        {
            var security = new PipeSecurity();
            using var identity = WindowsIdentity.GetCurrent();
            if (identity?.User == null) return null;
            security.AddAccessRule(new PipeAccessRule(identity.User, PipeAccessRights.FullControl, AccessControlType.Allow));
            var system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
            security.AddAccessRule(new PipeAccessRule(system, PipeAccessRights.FullControl, AccessControlType.Allow));
            return security;
        }
        catch { return null; }
    }

    public sealed class BenchPipeClient
    {
        private readonly BenchPipeServer _owner;
        private readonly NamedPipeServerStream _pipe;
        private readonly ConcurrentQueue<string> _outbox = new ConcurrentQueue<string>();
        private readonly SemaphoreSlim _signal = new SemaphoreSlim(0, int.MaxValue);
        private readonly ConcurrentDictionary<long, byte> _cancelledIds = new ConcurrentDictionary<long, byte>();
        private readonly object _cacheGate = new object();
        private readonly Dictionary<long, string> _cache = new Dictionary<long, string>();
        private readonly Queue<long> _cacheOrder = new Queue<long>();
        private int _closed;
        private int _outstanding;

        public string Role { get; private set; }
        public bool IsClosed => _closed != 0;

        public BenchPipeClient(BenchPipeServer owner, NamedPipeServerStream pipe)
        {
            _owner = owner;
            _pipe = pipe;
        }

        public void StartThreads()
        {
            var rt = new Thread(ReadLoop) { IsBackground = true, Name = "HnpfBridge.ClientRead" };
            var st = new Thread(SendLoop) { IsBackground = true, Name = "HnpfBridge.ClientSend" };
            st.Start();
            rt.Start();
        }

        private void ReadLoop()
        {
            try
            {
                using var reader = new StreamReader(_pipe, Encoding.UTF8, false, 65536, true);
                while (!IsClosed)
                {
                    string line = reader.ReadLine();
                    if (line == null) break;
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    if (line.Length > 64 * 1024)
                    {
                        long badId = 0;
                        var m = System.Text.RegularExpressions.Regex.Match(line, "\\\"id\\\"\\s*:\\s*(\\d+)");
                        if (m.Success) long.TryParse(m.Groups[1].Value, out badId);
                        Send(RpcResponse.Fail(badId, 413, "Request line exceeds 64 KiB limit.").ToJsonLine());
                        Thread.Sleep(150);
                        break;
                    }

                    if (!JsonRpc.TryParseRequest(line, out var req, out _))
                    {
                        Send(RpcResponse.Fail(0, 400, "Invalid request JSON.").ToJsonLine());
                        if (Role == null) { Thread.Sleep(150); break; }
                        continue;
                    }

                    if (Role == null)
                    {
                        if (req.Method != "auth" || !_owner.HasValidTokens())
                        {
                            Send(RpcResponse.Fail(req.Id, 401, "unauthorized").ToJsonLine());
                            Thread.Sleep(150);
                            break;
                        }
                        string token = req.Str("token", "");
                        if (token == _owner.ControlToken && token.Length > 0) Role = "control";
                        else if (token == _owner.PlayerToken && token.Length > 0) Role = "player";
                        else
                        {
                            Send(RpcResponse.Fail(req.Id, 401, "unauthorized").ToJsonLine());
                            Thread.Sleep(150);
                            break;
                        }
                        Send(AuthResponse(req.Id));
                        continue;
                    }

                    if (req.Method == "auth")
                    {
                        Send(AuthResponse(req.Id));
                        continue;
                    }

                    if (req.Method == "cancel")
                    {
                        long targetId = req.Long("targetId", 0);
                        if (targetId != 0) _cancelledIds[targetId] = 1;
                        // Late cancels for already-completed requests never enter _inbox;
                        // bound set so they cannot accumulate over long runs.
                        if (_cancelledIds.Count > 512) _cancelledIds.Clear();
                        Send(RpcResponse.Ok(req.Id, new Dictionary<string, object> { ["cancelled"] = true }).ToJsonLine());
                        continue;
                    }

                    if (!BridgeAcl.IsAllowed(Role, req.Method))
                    {
                        Send(RpcResponse.Fail(req.Id, 403, "Forbidden for role " + Role).ToJsonLine());
                        continue;
                    }

                    if (TryGetCached(req.Id, out var cachedLine))
                    {
                        Send(cachedLine);
                        continue;
                    }

                    if (Interlocked.Increment(ref _outstanding) > MaxOutstandingPerClient)
                    {
                        Interlocked.Decrement(ref _outstanding);
                        Send(RpcResponse.Fail(req.Id, 429, "Too many outstanding requests.").ToJsonLine());
                        continue;
                    }

                    _owner._inbox.Enqueue(new QueuedRequest { Request = req, Client = this });
                }
            }
            catch (Exception)
            {
                // Pipe closed or client disconnected: normal teardown path.
            }
            finally { Close(); }
        }

        private string AuthResponse(long id)
            => RpcResponse.Ok(id, new Dictionary<string, object>
            {
                ["ok"] = true, ["authenticated"] = true, ["role"] = Role, ["protocol"] = 2,
            }).ToJsonLine();

        public bool IsCancelled(long id) => _cancelledIds.ContainsKey(id);

        public void ForgetCancelled(long id) => _cancelledIds.TryRemove(id, out _);

        public void CompleteOne()
        {
            if (Interlocked.Decrement(ref _outstanding) < 0) Interlocked.Exchange(ref _outstanding, 0);
        }

        public void CacheLine(long id, string line)
        {
            lock (_cacheGate)
            {
                if (!_cache.ContainsKey(id)) _cacheOrder.Enqueue(id);
                _cache[id] = line;
                while (_cacheOrder.Count > 256)
                {
                    long old = _cacheOrder.Dequeue();
                    _cache.Remove(old);
                }
            }
        }

        private bool TryGetCached(long id, out string line)
        {
            lock (_cacheGate) return _cache.TryGetValue(id, out line);
        }

        private void SendLoop()
        {
            try
            {
                while (!IsClosed)
                {
                    _signal.Wait();
                    while (_outbox.TryDequeue(out var line))
                    {
                        if (IsClosed || !_pipe.IsConnected) continue;
                        var bytes = Encoding.UTF8.GetBytes(line + "\n");
                        _pipe.Write(bytes, 0, bytes.Length);
                        _pipe.Flush();
                    }
                }
            }
            catch { }
            finally { Close(); }
        }

        public void Send(string line)
        {
            if (_closed != 0 || line == null) return;
            _outbox.Enqueue(line);
            try { _signal.Release(); } catch (SemaphoreFullException) { } catch { }
        }

        public void Close()
        {
            if (Interlocked.Exchange(ref _closed, 1) != 0) return;
            _owner.RemoveClient(this);
            try { _pipe.Dispose(); } catch { }
            try { _signal.Release(); } catch { }
        }
    }
}
