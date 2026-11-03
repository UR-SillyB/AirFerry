using AirFerry.Windows.Scan;
using Xunit;

namespace AirFerry.Windows.Tests;

public class ChunkSpillStoreTests
{
    [Fact]
    public void SequentialWritesBudgetOnlyNewBytesNotCumulativeOffset()
    {
        string dir = Path.Combine(Path.GetTempPath(), $"airferry-spill-{Guid.NewGuid():N}");
        long free = 12;
        int queries = 0;
        try
        {
            using var store = new ChunkSpillStore(dir, "budget",
                availableFreeSpace: _ => { queries++; return free; });
            for (int i = 0; i < 3; i++)
            {
                store.Write(i, 4, [1, 2, 3, 4]);
                free -= 4;
            }
            Assert.Equal(12, store.Length());
            Assert.Equal(3, queries);
            Assert.Throws<IOException>(() => store.Write(3, 4, [5]));
            Assert.False(store.HasChunk(3));
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void SparseHoleAndRewriteBothRequireFullWriteBudget()
    {
        string dir = Path.Combine(Path.GetTempPath(), $"airferry-spill-{Guid.NewGuid():N}");
        long free = 4;
        try
        {
            using var store = new ChunkSpillStore(dir, "holes", availableFreeSpace: _ => free);
            // A short final chunk may establish a long logical file with holes.
            store.Write(100, 4, [9]);
            Assert.Equal(401, store.Length());
            free = 3;
            Assert.Throws<IOException>(() => store.Write(0, 4, [1, 2, 3, 4]));
            Assert.False(store.HasChunk(0));
            Assert.Equal(new byte[4], store.ReadRange(0, 4));
            free = 4;
            store.Write(0, 4, [1, 2, 3, 4]);
            free = 0;
            Assert.Throws<IOException>(() => store.Write(0, 4, [5, 6, 7, 8]));
            Assert.True(store.HasChunk(0)); // preflight did not touch trusted bytes
            Assert.Equal(new byte[] { 1, 2, 3, 4 }, store.ReadRange(0, 4));
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void FailedRangeCopyPreservesDurablePairAcrossDisposeAndRetry()
    {
        string dir = Path.Combine(Path.GetTempPath(), $"airferry-spill-{Guid.NewGuid():N}");
        byte[] bytes = [1, 2, 3, 4];
        try
        {
            Af2LedgerStore ledger = Af2LedgerStore.Create(dir, "retry", 1 << 20, [0xAF]);
            string recoveryId = ledger.RecoveryId;
            string output = Path.Combine(dir, "output");
            Directory.CreateDirectory(output); // real, portable create-file failure
            using (var store = new ChunkSpillStore(dir, "retry"))
            {
                store.Write(0, 1 << 20, bytes);
                ledger.Commit(0);
                Assert.False(store.CopyRangeToFile(0, bytes.Length, output));
                Assert.Equal(bytes, store.ReadRange(0, bytes.Length));
                Assert.Equal(new[] { 0 }, ledger.CompletedIndices);
            }
            // Dispose must close, not discard the only backing copy.
            ledger = Af2LedgerStore.LoadMostRecent(dir)!;
            Assert.Equal(recoveryId, ledger.RecoveryId);
            Assert.Equal(new[] { 0 }, ledger.CompletedIndices);
            using var resumed = new ChunkSpillStore(dir, "retry", deleteExisting: false);
            resumed.MarkResumed(ledger.CompletedIndices);
            Directory.Delete(output);
            Assert.True(resumed.CopyRangeToFile(0, bytes.Length, output));
            Assert.Equal(bytes, File.ReadAllBytes(output));
            resumed.Discard();
            ledger.Discard();
            Assert.False(File.Exists(Path.Combine(dir, "af2-retry.partial")));
            Assert.Null(Af2LedgerStore.LoadMostRecent(dir));
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void ReadAllRewindsTheCachedWriterStream()
    {
        string dir = Path.Combine(Path.GetTempPath(), $"airferry-spill-{Guid.NewGuid():N}");
        byte[] first = [1, 2, 3, 4];
        byte[] second = [5, 6, 7, 8];
        try
        {
            var store = new ChunkSpillStore(dir, "rewind");
            store.Write(0, first.Length, first);
            store.Write(1, first.Length, second);

            Assert.Equal(first.Concat(second).ToArray(), store.ReadAll(8));
            store.Discard();
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void ClosePreservingBackingCanBeReopenedForResume()
    {
        string dir = Path.Combine(Path.GetTempPath(), $"airferry-spill-{Guid.NewGuid():N}");
        byte[] chunk = [1, 2, 3, 4];
        try
        {
            var first = new ChunkSpillStore(dir, "pause");
            first.Write(0, chunk.Length, chunk);
            first.ClosePreservingBacking();

            string path = Path.Combine(dir, "af2-pause.partial");
            Assert.True(File.Exists(path));

            var resumed = new ChunkSpillStore(dir, "pause", deleteExisting: false);
            resumed.MarkResumed([0]);
            Assert.True(resumed.HasChunk(0));
            Assert.Equal(chunk, resumed.ReadRange(0, chunk.Length));
            resumed.Discard();
            Assert.False(File.Exists(path));
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void InvalidationWithdrawsTrustUntilReplacementIsDurable()
    {
        string dir = Path.Combine(Path.GetTempPath(), $"airferry-spill-{Guid.NewGuid():N}");
        try
        {
            var store = new ChunkSpillStore(dir, "repair");
            store.Write(0, 4, [1, 2, 3, 4]);
            Assert.True(store.HasChunk(0));

            store.Invalidate(0);
            Assert.False(store.HasChunk(0));
            // Bytes remain readable only as the caller's hash-gated last resort.
            Assert.Equal(new byte[] { 1, 2, 3, 4 }, store.ReadRange(0, 4));

            store.Write(0, 4, [5, 6, 7, 8]);
            Assert.True(store.HasChunk(0));
            Assert.Equal(new byte[] { 5, 6, 7, 8 }, store.ReadRange(0, 4));
            store.Discard();
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void CopyRangeRefusesToDeleteAnExistingDestination()
    {
        string dir = Path.Combine(Path.GetTempPath(), $"airferry-spill-{Guid.NewGuid():N}");
        string destination = Path.Combine(dir, "valuable.bin");
        try
        {
            var store = new ChunkSpillStore(dir, "existing-output");
            store.Write(0, 4, [1, 2, 3, 4]);
            File.WriteAllBytes(destination, [9, 9, 9]);

            Assert.False(store.CopyRangeToFile(0, 4, destination));
            Assert.Equal(new byte[] { 9, 9, 9 }, File.ReadAllBytes(destination));
            store.Discard();
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Theory]
    [InlineData("../../evil")]
    [InlineData(@"..\..\evil")]
    [InlineData("a/b")]
    [InlineData(@"a\b")]
    [InlineData("tid x")]
    [InlineData("c:evil")]
    public void RejectsATransferIdThatCouldEscapeTheSpillDirectory(string hostile)
    {
        // The id is written to before Af2LedgerStore.Create validates it, so
        // the spill store must reject a traversing id itself.
        string dir = Path.Combine(Path.GetTempPath(), $"airferry-spill-{Guid.NewGuid():N}");
        try
        {
            Assert.Throws<ArgumentException>(() => new ChunkSpillStore(dir, hostile));
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void AcceptsAnEmptyIdAndOrdinaryHexIds()
    {
        string dir = Path.Combine(Path.GetTempPath(), $"airferry-spill-{Guid.NewGuid():N}");
        try
        {
            new ChunkSpillStore(dir, "").Discard();
            new ChunkSpillStore(dir, "a1b2c3").Discard();
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void RejectsChunkIndexOutsideProtocolBudgetBeforeCreatingSparseFile()
    {
        string dir = Path.Combine(Path.GetTempPath(), $"airferry-spill-{Guid.NewGuid():N}");
        try
        {
            var store = new ChunkSpillStore(dir, "index-cap");

            Assert.Throws<ArgumentOutOfRangeException>(() =>
                store.Write(131_072, 32 * 1024 * 1024, [1]));
            Assert.False(File.Exists(Path.Combine(dir, "af2-index-cap.partial")));
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }
}
