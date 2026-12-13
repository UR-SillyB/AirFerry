using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace AirFerry.Windows.Scan;

/// <summary>
/// Sparse on-disk staging for completed AF2 chunks — the receiver-side half of
/// the bounded-memory ledger (plan E2), the C# twin of Android's
/// <c>ChunkSpillStore.kt</c>.
/// <para>
/// Completed chunks are RAW (post-decode, post-decompress) and fixed-size
/// except the last, so the spill file's layout IS the canonical content
/// stream: chunk <c>i</c> lives at byte offset <c>i * chunkRawSize</c>. The
/// file is then read at recovery time so the full stream never has to exist
/// in native memory — chunks are evicted (<c>ReceiverForgetChunk</c>) as soon
/// as they are spilled.
/// </para>
/// <para>
/// Only ever touched from the pool's serialized ingest callback (under
/// <c>IngestLock</c>) and the recovery core that runs under the same lock, so
/// a single <see cref="FileStream"/> needs no extra synchronization. Every
/// open uses <c>FileAccess.ReadWrite</c> on the cached handle — a read-only
/// handle cached by a read path (e.g. resume re-verification) would poison
/// all later <see cref="Write"/> calls with <c>NotSupportedException</c>.
/// </para>
/// </summary>
public sealed class ChunkSpillStore : IDisposable
{
    private const int MaxChunkCount = 131_072;
    private readonly string _path;
    private readonly Func<string, long?> _availableFreeSpace;
    private FileStream? _stream;
    /// <summary>
    /// Chunk indices known to hold spilled bytes: written this session or
    /// resumed via <see cref="MarkResumed"/>. The spill is a sparse file, so
    /// its LENGTH cannot prove completeness (holes read as zeros) — recovery
    /// consults this set before trusting a range.
    /// </summary>
    private readonly HashSet<int> _knownChunks = new();

    public ChunkSpillStore(string dir, string transferIdHex, bool deleteExisting = true,
        Func<string, long?>? availableFreeSpace = null)
    {
        _availableFreeSpace = availableFreeSpace ?? QueryAvailableFreeSpace;
        Directory.CreateDirectory(dir);
        // The id arrives straight from the native snapshot JSON and is written
        // to BEFORE Af2LedgerStore.Create applies the same check, so
        // containment must not rest on the core's hex encoding alone. Reject
        // here, where no bytes have been written yet.
        if (transferIdHex.Length > 0 && !Af2LedgerStore.IsSafeTransferId(transferIdHex))
        {
            throw new ArgumentException("Invalid AF2 transfer id", nameof(transferIdHex));
        }
        string id = string.IsNullOrEmpty(transferIdHex) ? "session" : transferIdHex;
        _path = Path.Combine(dir, $"af2-{id}.partial");
        // A same-id orphan from an earlier attempt must not leak bytes into
        // this transfer's stream — EXCEPT on §12 resume, where the existing
        // file IS this transfer's durable chunk data and must survive.
        if (deleteExisting)
        {
            try { File.Delete(_path); } catch (IOException) { }
        }
    }

    /// <summary>pwrite one completed chunk at its canonical-stream offset.</summary>
    public void Write(int index, int chunkRawSize, byte[] bytes)
    {
        if (index < 0 || index >= MaxChunkCount || chunkRawSize <= 0 || bytes.Length == 0 ||
            bytes.Length > chunkRawSize)
        {
            throw new ArgumentOutOfRangeException(nameof(index), "invalid spill chunk");
        }
        // Available space already excludes earlier writes. Budget only this
        // write, conservatively even for a rewrite. Neither the cumulative end
        // offset nor end - Length measures allocation: Length includes holes.
        long needed = bytes.LongLength;
        if (_availableFreeSpace(_path) is long free && free < needed)
        {
            throw new IOException(
                $"insufficient space for AF2 spill ({free} free, {needed} needed)");
        }
        // A rewrite can partially damage a previously-good range before an
        // I/O/Flush(true) failure is reported. Withdraw the durable bit first;
        // only a fully flushed replacement may add it back.
        _knownChunks.Remove(index);
        bool openedNew = _stream is null;
        FileStream fs = _stream ??= new FileStream(
            _path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        if (openedNew)
        {
            TryMarkSparse(fs);
        }
        fs.Seek((long)index * chunkRawSize, SeekOrigin.Begin);
        fs.Write(bytes, 0, bytes.Length);
        // §12 durability invariant: the caller may journal + evict the native
        // chunk only after this returns. A Flush(true) failure must propagate.
        fs.Flush(true);
        _knownChunks.Add(index);
    }

    private static long? QueryAvailableFreeSpace(string path)
    {
        try
        {
            string? root = Path.GetPathRoot(Path.GetFullPath(path));
            return root is null ? null : new DriveInfo(root).AvailableFreeSpace;
        }
        catch (ArgumentException)
        {
            // UNC / unmapped roots: let the actual write report exhaustion.
            return null;
        }
    }

    /// <summary>Logical spill length, NOT allocated bytes (includes holes).</summary>
    public long Length()
    {
        if (_stream is not null)
        {
            return _stream.Length;
        }
        return File.Exists(_path) ? new FileInfo(_path).Length : 0L;
    }

    /// <summary>
    /// Read the whole canonical stream back (recovery time). Returns
    /// <see langword="null"/> when the spill is shorter than
    /// <paramref name="totalRawSize"/> (incomplete) — callers then fall back to
    /// the native assemble path.
    /// </summary>
    public byte[]? ReadAll(ulong totalRawSize)
    {
        if (totalRawSize == 0 || totalRawSize > int.MaxValue)
        {
            return null;
        }
        if (_stream is null && !File.Exists(_path))
        {
            return null;
        }
        FileStream fs;
        try
        {
            fs = _stream ??= new FileStream(
                _path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        }
        catch (IOException)
        {
            return null;
        }
        if ((ulong)fs.Length < totalRawSize)
        {
            return null;
        }
        // The cached read/write stream is left at the end of the most recent
        // pwrite. Whole-stream recovery must explicitly rewind; otherwise a
        // same-process completion reads EOF and incorrectly falls back to
        // native chunks that may already have been evicted.
        fs.Seek(0, SeekOrigin.Begin);
        var buf = new byte[totalRawSize];
        int done = 0;
        while (done < buf.Length)
        {
            int n = fs.Read(buf, done, buf.Length - done);
            if (n <= 0)
            {
                return null;
            }
            done += n;
        }
        return buf;
    }

    /// <summary>
    /// Stream one canonical range into a destination file with bounded memory.
    /// The partial destination is removed on failure.
    /// </summary>
    public bool CopyRangeToFile(long offset, long size, string destinationPath,
        int bufferSize = 1024 * 1024) =>
        CopyRangeToFile(offset, size, destinationPath, out _, bufferSize);

    public bool CopyRangeToFile(long offset, long size, string destinationPath,
        out string? sha256Hex, int bufferSize = 1024 * 1024)
    {
        sha256Hex = null;
        if (offset < 0 || size < 0 || bufferSize <= 0)
        {
            return false;
        }
        if (size == 0)
        {
            string? emptyDir = Path.GetDirectoryName(destinationPath);
            if (emptyDir is not null) Directory.CreateDirectory(emptyDir);
            using var _ = new FileStream(
                destinationPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            sha256Hex = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
            return true;
        }
        if (_stream is null && !File.Exists(_path))
        {
            return false;
        }
        FileStream fs;
        try
        {
            fs = _stream ??= new FileStream(
                _path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        }
        catch (IOException)
        {
            return false;
        }
        if (offset > fs.Length || size > fs.Length - offset)
        {
            return false;
        }
        string? dir = Path.GetDirectoryName(destinationPath);
        if (dir is not null) Directory.CreateDirectory(dir);
        bool createdDestination = false;
        try
        {
            fs.Seek(offset, SeekOrigin.Begin);
            using var sha = System.Security.Cryptography.IncrementalHash.CreateHash(
                System.Security.Cryptography.HashAlgorithmName.SHA256);
            using var output = new FileStream(
                destinationPath, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                bufferSize, FileOptions.SequentialScan | FileOptions.WriteThrough);
            createdDestination = true;
            byte[] buffer = new byte[(int)Math.Min((long)bufferSize, Math.Max(1L, size))];
            long remaining = size;
            while (remaining > 0)
            {
                int want = (int)Math.Min(buffer.Length, remaining);
                int read = fs.Read(buffer, 0, want);
                if (read <= 0) throw new EndOfStreamException("spill range truncated");
                output.Write(buffer, 0, read);
                sha.AppendData(buffer, 0, read);
                remaining -= read;
            }
            output.Flush(flushToDisk: true);
            if (new FileInfo(destinationPath).Length != size)
            {
                return false;
            }
            sha256Hex = Convert.ToHexString(sha.GetHashAndReset()).ToLowerInvariant();
            return true;
        }
        catch
        {
            sha256Hex = null;
            if (createdDestination)
            {
                try { File.Delete(destinationPath); } catch { }
            }
            return false;
        }
    }

    /// <summary>Does this chunk hold spilled bytes (written or resumed)?</summary>
    public bool HasChunk(int index) => _knownChunks.Contains(index);

    /// <summary>
    /// Stop trusting one sparse range while keeping its bytes available as a
    /// hash-gated last resort. A re-supplied native chunk can overwrite it.
    /// </summary>
    public void Invalidate(int index) => _knownChunks.Remove(index);

    /// <summary>Register chunks a §12 resume knows are durable in the spill.</summary>
    public void MarkResumed(IEnumerable<int> indices)
    {
        foreach (int i in indices)
        {
            _knownChunks.Add(i);
        }
    }

    /// <summary>Delete only after successful publication or explicit abandonment.</summary>
    public void Discard()
    {
        ClosePreservingBacking();
        try { File.Delete(_path); } catch (IOException) { }
    }

    /// <summary>
    /// Close this process's handle while preserving the durable backing for a
    /// later §12 resume (user pause, device loss, or application shutdown).
    /// </summary>
    public void ClosePreservingBacking()
    {
        try { _stream?.Dispose(); } catch (IOException) { }
        _stream = null;
        _knownChunks.Clear();
    }

    /// <summary>
    /// Read one canonical-stream range (§12 reopen re-verification reads
    /// individual chunks back). Returns null when the spill is shorter than
    /// the requested range end.
    /// </summary>
    public byte[]? ReadRange(long offset, long size)
    {
        if (offset < 0 || size < 0 || size > int.MaxValue)
        {
            return null;
        }
        if (_stream is null && !File.Exists(_path))
        {
            return null;
        }
        FileStream fs;
        try
        {
            fs = _stream ??= new FileStream(
                _path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        }
        catch (IOException)
        {
            return null;
        }
        if (offset > fs.Length || size > fs.Length - offset)
        {
            return null;
        }
        var buf = new byte[size];
        fs.Seek(offset, SeekOrigin.Begin);
        int done = 0;
        while (done < buf.Length)
        {
            int n = fs.Read(buf, done, buf.Length - done);
            if (n <= 0)
            {
                return null;
            }
            done += n;
        }
        return buf;
    }

    /// <summary>Release the handle; deleting durable data always requires Discard.</summary>
    public void Dispose() => ClosePreservingBacking();

    private const uint FsctlSetSparse = 0x000900C4;

    private static void TryMarkSparse(FileStream fs)
    {
        if (!OperatingSystem.IsWindows()) return;
        try
        {
            _ = DeviceIoControl(
                fs.SafeFileHandle,
                FsctlSetSparse,
                IntPtr.Zero,
                0,
                IntPtr.Zero,
                0,
                out _,
                IntPtr.Zero);
        }
        catch
        {
            // Non-NTFS filesystems (e.g. exFAT) may reject FSCTL_SET_SPARSE; ignore cleanly.
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(
        SafeFileHandle hDevice,
        uint dwIoControlCode,
        IntPtr lpInBuffer,
        int nInBufferSize,
        IntPtr lpOutBuffer,
        int nOutBufferSize,
        out int lpBytesReturned,
        IntPtr lpOverlapped);
}
