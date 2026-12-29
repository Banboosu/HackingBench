using Hacknet;
using HarmonyLib;
using Microsoft.Xna.Framework;
using Microsoft.Xna.Framework.Graphics;

namespace HnpfMcpBridge;

public sealed class CaptureTicket
{
    private int _done;
    public long Id { get; set; }
    public string Base64 { get; set; }
    public string Error { get; set; }
    public bool Done => Volatile.Read(ref _done) != 0;
    public void Complete(string base64, string error)
    {
        Base64 = base64;
        Error = error;
        Volatile.Write(ref _done, 1);
    }
}

/// <summary>
/// Frame capture requested by bench.capture, read on Game1.Draw Postfix (after
/// frame rendered) and PNG-encoded on a background thread with frame id caching.
/// </summary>
public static class ScreenshotCapture
{
    private static readonly object Gate = new object();
    private static long _nextId = 1;
    private static long _frameSeq = 0;
    private static CaptureTicket _pendingTicket;
    private static string _cachedPngBase64;

    public static CaptureTicket RequestCapture()
    {
        lock (Gate)
        {
            // Coalesce simultaneous capture requests onto one fresh frame read.
            if (_pendingTicket != null && !_pendingTicket.Done) return _pendingTicket;
            var ticket = new CaptureTicket { Id = _nextId++ };
            _pendingTicket = ticket;
            return ticket;
        }
    }

    public static void OnDrawPostfix()
    {
        CaptureTicket ticket;
        lock (Gate)
        {
            ticket = _pendingTicket;
            if (ticket == null || ticket.Done) return;
        }

        Color[] pixels = null;
        int width = 0, height = 0;
        try
        {
            var device = Game1.getSingleton()?.graphics?.GraphicsDevice;
            if (device == null) throw new InvalidOperationException("GraphicsDevice is not available.");
            var pp = device.PresentationParameters;
            width = pp.BackBufferWidth;
            height = pp.BackBufferHeight;
            if (width <= 0 || height <= 0 || (long)width * height > 4096L * 2160L)
                throw new InvalidOperationException("Game framebuffer dimensions are invalid.");
            pixels = new Color[width * height];
            device.GetBackBufferData(pixels);
        }
        catch (Exception ex)
        {
            ticket.Complete(null, ex.Message);
            return;
        }

        Interlocked.Increment(ref _frameSeq);
        _ = Task.Run(() =>
        {
            try
            {
                var rgba = new byte[width * height * 4];
                for (int i = 0; i < pixels.Length; i++)
                {
                    int o = i * 4;
                    rgba[o] = pixels[i].R;
                    rgba[o + 1] = pixels[i].G;
                    rgba[o + 2] = pixels[i].B;
                    rgba[o + 3] = pixels[i].A;
                }
                var png = PngEncoder.EncodeRgba(rgba, width, height);
                string b64 = Convert.ToBase64String(png);
                lock (Gate)
                {
                    _cachedPngBase64 = b64;
                }
                ticket.Complete(b64, null);
            }
            catch (Exception ex)
            {
                ticket.Complete(null, ex.Message);
            }
        });
    }

    public static Dictionary<string, object> ResultFor(CaptureTicket ticket, bool allowCachedFallback)
    {
        if (ticket.Base64 != null)
            return new Dictionary<string, object> { ["mimeType"] = "image/png", ["data"] = ticket.Base64 };
        if (allowCachedFallback)
        {
            lock (Gate)
            {
                if (_cachedPngBase64 != null)
                    return new Dictionary<string, object> { ["mimeType"] = "image/png", ["data"] = _cachedPngBase64 };
            }
        }
        return null;
    }
}

[HarmonyPatch(typeof(Game1), nameof(Game1.Draw))]
public static class BenchDrawCapturePatch
{
    public static void Postfix() => ScreenshotCapture.OnDrawPostfix();
}
