using System;
using System.IO;
using System.IO.Compression;

namespace HnpfMcpBridge;

/// <summary>
/// Pure C# PNG encoder (RGBA8) using zlib-wrapped DeflateStream + CRC32/Adler32.
/// Runs on a background thread so the main thread never blocks on PNG compression.
/// </summary>
public static class PngEncoder
{
    private static readonly uint[] CrcTable = BuildCrcTable();

    private static uint[] BuildCrcTable()
    {
        var table = new uint[256];
        for (uint i = 0; i < 256; i++)
        {
            uint c = i;
            for (int k = 0; k < 8; k++) c = (c & 1) != 0 ? 0xEDB88320u ^ (c >> 1) : c >> 1;
            table[i] = c;
        }
        return table;
    }

    private static uint Crc32(byte[] data, int offset, int count)
    {
        uint c = 0xFFFFFFFFu;
        for (int i = 0; i < count; i++) c = CrcTable[(c ^ data[offset + i]) & 0xFF] ^ (c >> 8);
        return ~c;
    }

    private static uint Adler32(byte[] data, int offset, int count)
    {
        uint a = 1, b = 0;
        for (int i = 0; i < count; i++)
        {
            a = (a + data[offset + i]) % 65521u;
            b = (b + a) % 65521u;
        }
        return (b << 16) | a;
    }

    private static void WriteUInt32BE(Stream stream, uint value)
    {
        stream.WriteByte((byte)(value >> 24));
        stream.WriteByte((byte)(value >> 16));
        stream.WriteByte((byte)(value >> 8));
        stream.WriteByte((byte)value);
    }

    private static void WriteChunk(Stream stream, string type, byte[] payload)
    {
        var typeBytes = new byte[4];
        for (int i = 0; i < 4; i++) typeBytes[i] = (byte)type[i];
        WriteUInt32BE(stream, (uint)payload.Length);
        stream.Write(typeBytes, 0, 4);
        stream.Write(payload, 0, payload.Length);

        var crcInput = new byte[4 + payload.Length];
        Buffer.BlockCopy(typeBytes, 0, crcInput, 0, 4);
        Buffer.BlockCopy(payload, 0, crcInput, 4, payload.Length);
        WriteUInt32BE(stream, Crc32(crcInput, 0, crcInput.Length));
    }

    public static byte[] EncodeRgba(byte[] rgba, int width, int height)
    {
        if (rgba == null || width <= 0 || height <= 0 || rgba.Length < (long)width * height * 4)
            throw new ArgumentException("Invalid RGBA buffer dimensions.");

        int stride = width * 4;
        var raw = new byte[(stride + 1) * height];
        for (int y = 0; y < height; y++)
        {
            int dst = y * (stride + 1);
            raw[dst] = 0; // filter type None
            Buffer.BlockCopy(rgba, y * stride, raw, dst + 1, stride);
        }

        byte[] compressed;
        using (var ms = new MemoryStream())
        {
            ms.WriteByte(0x78); // zlib CMF
            ms.WriteByte(0x9C); // zlib FLG (default compression check bits)
            using (var deflate = new DeflateStream(ms, CompressionMode.Compress, true))
                deflate.Write(raw, 0, raw.Length);
            uint adler = Adler32(raw, 0, raw.Length);
            ms.WriteByte((byte)(adler >> 24));
            ms.WriteByte((byte)(adler >> 16));
            ms.WriteByte((byte)(adler >> 8));
            ms.WriteByte((byte)adler);
            compressed = ms.ToArray();
        }

        using var output = new MemoryStream();
        output.Write(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }, 0, 8);
        var ihdr = new byte[13];
        ihdr[0] = (byte)(width >> 24); ihdr[1] = (byte)(width >> 16); ihdr[2] = (byte)(width >> 8); ihdr[3] = (byte)width;
        ihdr[4] = (byte)(height >> 24); ihdr[5] = (byte)(height >> 16); ihdr[6] = (byte)(height >> 8); ihdr[7] = (byte)height;
        ihdr[8] = 8;  // bit depth
        ihdr[9] = 6;  // RGBA
        WriteChunk(output, "IHDR", ihdr);
        WriteChunk(output, "IDAT", compressed);
        WriteChunk(output, "IEND", Array.Empty<byte>());
        return output.ToArray();
    }
}
