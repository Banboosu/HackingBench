using System.Globalization;
using System.Runtime.CompilerServices;
using System.Web.Script.Serialization;

namespace HnpfMcpBridge;

public sealed class RpcRequest
{
    public long Id { get; set; }
    public string Method { get; set; } = "";
    public Dictionary<string, object> Params { get; set; } = new Dictionary<string, object>();
    public long ExpiresAt { get; set; }

    public string Str(string key, string fallback = null)
        => ParamReader.Str(Params, key, fallback);
    public int Int(string key, int fallback)
        => ParamReader.Int(Params, key, fallback);
    public long Long(string key, long fallback)
        => ParamReader.Long(Params, key, fallback);
}

public sealed class RpcResponse
{
    public long Id { get; set; }
    public object Result { get; set; }
    public int ErrorCode { get; set; }
    public string ErrorMessage { get; set; }

    public static RpcResponse Ok(long id, object result) => new RpcResponse { Id = id, Result = result };
    public static RpcResponse Fail(long id, int code, string message) => new RpcResponse { Id = id, ErrorCode = code, ErrorMessage = message };

    public string ToJsonLine()
    {
        if (ErrorMessage != null)
            return JsonRpc.Serialize(new Dictionary<string, object>
            {
                ["id"] = Id,
                ["error"] = new Dictionary<string, object> { ["code"] = ErrorCode, ["message"] = ErrorMessage },
            });
        return JsonRpc.Serialize(new Dictionary<string, object> { ["id"] = Id, ["result"] = Result });
    }
}

public static class JsonRpc
{
    private static readonly JavaScriptSerializer Serializer = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

    public static string Serialize(object value) => Serializer.Serialize(value);

    public static bool TryParseRequest(string line, out RpcRequest request, out string error)
    {
        request = null;
        error = null;
        try
        {
            var dict = Serializer.Deserialize<Dictionary<string, object>>(line);
            if (dict == null || !dict.TryGetValue("method", out var methodObj) || methodObj == null)
            {
                error = "Missing method.";
                return false;
            }
            var req = new RpcRequest
            {
                Method = methodObj.ToString(),
                Params = new Dictionary<string, object>(),
            };
            if (dict.TryGetValue("id", out var idObj) && idObj != null)
            {
                if (idObj is bool || !TryConvertInt64(idObj, out long id))
                {
                    error = "Invalid id.";
                    return false;
                }
                req.Id = id;
            }
            if (dict.TryGetValue("params", out var pObj) && pObj is Dictionary<string, object> pDict)
                req.Params = pDict;
            if (dict.TryGetValue("expiresAt", out var expObj) && expObj != null && TryConvertInt64(expObj, out long exp))
                req.ExpiresAt = exp;
            request = req;
            return true;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
    }

    private static bool TryConvertInt64(object value, out long result)
    {
        try
        {
            result = Convert.ToInt64(value, CultureInfo.InvariantCulture);
            return true;
        }
        catch
        {
            result = 0;
            return false;
        }
    }

    public static long ToInt64(object value, long fallback)
        => value == null || value is bool ? fallback : (TryConvertInt64(value, out long v) ? v : fallback);

    public static int ToInt32(object value, int fallback)
    {
        long v = ToInt64(value, fallback);
        if (v < int.MinValue || v > int.MaxValue) return fallback;
        return (int)v;
    }
}

public static class ParamReader
{
    public static string Str(Dictionary<string, object> p, string key, string fallback = null)
    {
        if (p == null || !p.TryGetValue(key, out var v) || v == null) return fallback;
        if (v is string s) return s;
        if (v is Dictionary<string, object> || v is System.Collections.IList) return fallback;
        return v.ToString();
    }

    public static int Int(Dictionary<string, object> p, string key, int fallback)
        => p == null || !p.TryGetValue(key, out var v) ? fallback : JsonRpc.ToInt32(v, fallback);

    public static long Long(Dictionary<string, object> p, string key, long fallback)
        => p == null || !p.TryGetValue(key, out var v) ? fallback : JsonRpc.ToInt64(v, fallback);

    public static List<string> StringList(Dictionary<string, object> p, string key)
    {
        var result = new List<string>();
        if (p == null || !p.TryGetValue(key, out var v) || !(v is System.Collections.IEnumerable seq) || v is string)
            return result;
        foreach (var item in seq)
            if (item != null && !(item is Dictionary<string, object>)) result.Add(item.ToString());
        return result;
    }
}

public sealed class ReferenceComparer<T> : IEqualityComparer<T> where T : class
{
    public static readonly ReferenceComparer<T> Instance = new ReferenceComparer<T>();
    public bool Equals(T x, T y) => ReferenceEquals(x, y);
    public int GetHashCode(T obj) => obj == null ? 0 : RuntimeHelpers.GetHashCode(obj);
}
