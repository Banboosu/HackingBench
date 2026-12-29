using Hacknet;
using Hacknet.PlatformAPI.Storage;

namespace HnpfMcpBridge;

/// <summary>
/// Non-circular save isolation verifier: checks the real FolderPath field used by
/// LocalDocumentsStorageMethod writes, FullFolderPath consistency, Steam/cloud
/// state, expected run directory and a real on-disk write/read/delete probe.
/// </summary>
public static class StorageIsolation
{
    public static string StartupError { get; set; }

    private static bool IsStrictlyUnder(string childFull, string rootFull)
    {
        if (string.IsNullOrEmpty(childFull) || string.IsNullOrEmpty(rootFull)) return false;
        string rootPrefix = rootFull.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
            + Path.DirectorySeparatorChar;
        return childFull.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase);
    }

    public static LocalDocumentsStorageMethod Verify(string expectedRunDirParam, bool runProbe)
    {
        try
        {
            if (!string.IsNullOrEmpty(StartupError))
                throw new InvalidOperationException(StartupError);

            string envDocs = Environment.GetEnvironmentVariable("HACKINGBENCH_DOCUMENTS");
            if (string.IsNullOrWhiteSpace(envDocs) || !Path.IsPathRooted(envDocs))
                throw new InvalidOperationException("HACKINGBENCH_DOCUMENTS environment variable is missing or not rooted.");
            string docsFull = Path.GetFullPath(envDocs);

            string expectedRoot = expectedRunDirParam;
            if (string.IsNullOrWhiteSpace(expectedRoot))
            {
                var parent = Directory.GetParent(docsFull);
                expectedRoot = parent?.FullName;
            }
            if (string.IsNullOrWhiteSpace(expectedRoot) || !Path.IsPathRooted(expectedRoot))
                throw new InvalidOperationException("expectedRunDir is missing or not rooted.");
            string expectedFull = Path.GetFullPath(expectedRoot);
            if (!IsStrictlyUnder(docsFull, expectedFull))
                throw new InvalidOperationException($"HACKINGBENCH_DOCUMENTS ({docsFull}) is not inside expected runDir ({expectedFull}).");

            if (PlatformAPISettings.RemoteStorageRunning)
                throw new InvalidOperationException("Remote cloud storage is running.");

            var methods = SaveFileManager.StorageMethods;
            if (methods == null || methods.Count == 0)
                throw new InvalidOperationException("storage_not_initialized: SaveFileManager.StorageMethods is empty.");

            foreach (var m in methods)
                if (m != null && m.ShouldWrite && m.GetType().Name == "SteamCloudStorageMethod")
                    throw new InvalidOperationException("SteamCloudStorageMethod is writable.");

            var local = methods.OfType<LocalDocumentsStorageMethod>().FirstOrDefault()
                ?? methods.FirstOrDefault(s => s is LocalDocumentsStorageMethod) as LocalDocumentsStorageMethod;
            if (local == null)
                throw new InvalidOperationException("storage_not_initialized: LocalDocumentsStorageMethod was not found.");
            if (string.IsNullOrWhiteSpace(local.FolderPath) || !Path.IsPathRooted(local.FolderPath))
                throw new InvalidOperationException("storage_not_initialized: local.FolderPath is not populated yet.");

            string folderFull = Path.GetFullPath(local.FolderPath);
            string fullFolderProp = Path.GetFullPath(local.FullFolderPath ?? "");
            if (!IsStrictlyUnder(folderFull, expectedFull))
                throw new InvalidOperationException($"FolderPath ({folderFull}) is outside expected runDir ({expectedFull}).");
            if (!IsStrictlyUnder(fullFolderProp, expectedFull))
                throw new InvalidOperationException($"FullFolderPath ({fullFolderProp}) is outside expected runDir ({expectedFull}).");

            if (runProbe) RunWriteProbe(local, folderFull);
            return local;
        }
        catch (Exception ex)
        {
            string msg = ex.Message != null
                && (ex.Message.StartsWith("Storage isolation check failed:", StringComparison.Ordinal)
                    || ex.Message.StartsWith("storage_not_initialized:", StringComparison.Ordinal))
                ? ex.Message
                : "Storage isolation check failed: " + ex.Message;
            throw new InvalidOperationException(msg, ex);
        }
    }

    private static void RunWriteProbe(LocalDocumentsStorageMethod local, string folderFull)
    {
        string probeName = ".bench-probe-" + Guid.NewGuid().ToString("N") + ".tmp";
        string probePath = Path.Combine(folderFull, probeName);
        try
        {
            local.WriteFileData(probeName, "probe-ok");
            if (!File.Exists(probePath))
                throw new InvalidOperationException("WriteFileData probe did not create a file in FolderPath.");

            string readBack = null;
            using (var stream = local.GetFileReadStream(probeName))
            {
                if (stream == null) throw new InvalidOperationException("GetFileReadStream returned null for probe.");
                using (var reader = new StreamReader(stream)) readBack = reader.ReadToEnd();
            }
            if (readBack != "probe-ok")
                throw new InvalidOperationException("Storage probe read-back content mismatch.");
        }
        finally
        {
            try { if (File.Exists(probePath)) File.Delete(probePath); } catch { }
        }
    }

    public static string GetLocalSaveRootOrEmpty()
    {
        try
        {
            var local = SaveFileManager.StorageMethods?.OfType<LocalDocumentsStorageMethod>().FirstOrDefault();
            return local?.FolderPath ?? Environment.GetEnvironmentVariable("HACKINGBENCH_SAVE_DIR") ?? "";
        }
        catch
        {
            return "";
        }
    }
}
