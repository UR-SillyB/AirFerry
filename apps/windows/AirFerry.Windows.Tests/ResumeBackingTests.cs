using AirFerry.Windows.Scan;
using Xunit;

namespace AirFerry.Windows.Tests;

/// <summary>
/// P0 stop/reset race-guard tests for <see cref="ResumeBacking"/> — the
/// Windows receiver's §12 durable pair (ChunkSpillStore spill +
/// Af2LedgerStore journal). The historical defect: StopScanCore nulled the
/// spill field without the ingest lock, so a worker draining a completed
/// chunk re-read null and its <c>??=</c> fallback constructed a FRESH
/// ChunkSpillStore (deleteExisting: true) — deleting the just-preserved
/// .partial bytes, overwriting the ledger header and orphaning the old
/// FileStream. These tests pin the guard's invariants:
/// <list type="bullet">
/// <item>after a stop latch, drain-side creation is refused and NOTHING is
/// (re)created on disk;</item>
/// <item>a detached pair is handed over exactly once and its preserved bytes
/// survive;</item>
/// <item>concurrent stop vs. drain (simulated with the same lock topology as
/// the real pipeline: the whole drain under one lock, the detach under the
/// same lock) never truncates, deletes or orphans the preserved pair.</item>
/// </list>
/// </summary>
public class ResumeBackingTests
{
    private const int ChunkRawSize = 1 << 20; // wire-legal (Af2LedgerStore.Create gate)
    private const int PayloadSize = 4; // small payloads keep the tests fast
    private const string Tid = "aabbccdd";

    private static byte[] RootFrame => Enumerable.Repeat((byte)0xAF, 26).ToArray();

    private static string TempRoot()
    {
        string dir = Path.Combine(Path.GetTempPath(), "AirFerry.ResumeBackingTests",
            Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static byte[] ChunkBytes(int index) =>
        [(byte)index, (byte)(index ^ 0xFF), (byte)(index * 7), 0x5A];

    [Fact]
    public void TryEnsureCreatesPairOnceAndReusesIt()
    {
        string dir = TempRoot();
        var backing = new ResumeBacking();
        try
        {
            Assert.True(backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore spill1, out Af2LedgerStore ledger1));
            Assert.True(backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore spill2, out Af2LedgerStore ledger2));
            Assert.Same(spill1, spill2);
            Assert.Same(ledger1, ledger2);
            Assert.Same(spill1, backing.Spill);
            Assert.Same(ledger1, backing.Ledger);
            // The journal file exists immediately; the spill file is created
            // lazily by the first Write.
            Assert.Single(Directory.GetFiles(dir, "af2-*.ledger.jsonl"));
            spill1.Write(0, ChunkRawSize, ChunkBytes(0));
            Assert.Equal(2, Directory.GetFiles(dir, "af2-*").Length);
        }
        finally
        {
            backing.DetachAll().Release();
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void StopLatchRefusesCreationAndTouchesNoDiskState()
    {
        string dir = TempRoot();
        var backing = new ResumeBacking();
        try
        {
            backing.BeginStop();
            Assert.True(backing.Stopping);
            Assert.False(backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore spill, out Af2LedgerStore ledger));
            Assert.Null(spill);
            Assert.Null(ledger);
            Assert.Null(backing.Spill);
            Assert.Null(backing.Ledger);
            // Refusal must be a true no-op: nothing created, nothing deleted.
            Assert.Empty(Directory.GetFiles(dir, "af2-*"));
            // Rearm (explicit restart) re-arms creation.
            backing.Rearm();
            Assert.True(backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out _, out _));
        }
        finally
        {
            backing.DetachAll().Release();
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void StopDuringDrainNeverDeletesOrRecreatesPreservedPair()
    {
        // Deterministic replay of the P0 interleaving:
        //  1. a §12-resumed pair is attached (sentinel chunk already durable);
        //  2. a worker enters the drain and grabs the pair;
        //  3. StopScanCore latches BeginStop + detaches under the ingest lock;
        //  4. the worker's write lands on the DETACHED (preserved) instance;
        //  5. any later drain attempt is refused — no fresh deleteExisting:true
        //     ChunkSpillStore is ever constructed over the preserved file.
        string dir = TempRoot();
        try
        {
            var resumedSpill = new ChunkSpillStore(dir, Tid, deleteExisting: false);
            resumedSpill.Write(0, ChunkRawSize, ChunkBytes(0)); // sentinel
            var resumedLedger = Af2LedgerStore.Create(dir, Tid, ChunkRawSize, RootFrame);
            resumedLedger.Commit(0);
            var backing = new ResumeBacking();
            backing.Attach(resumedSpill, resumedLedger, new SortedSet<int> { 0 });

            // (2) worker grabs the pair (would be under IngestLock).
            Assert.True(backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore drainSpill, out Af2LedgerStore drainLedger));
            Assert.Same(resumedSpill, drainSpill);

            // (3) stop path: latch + detach (StopScanCore holds IngestLock here).
            backing.BeginStop();
            ResumeBacking.DetachedPair detached = backing.Detach(preserveResume: true);
            Assert.Same(resumedSpill, detached.Spill);
            Assert.Same(resumedLedger, detached.Ledger);
            Assert.Null(backing.Spill);
            // preserveResume keeps the journal bound (resume candidate), and
            // hands cleanup NOTHING to delete:
            Assert.Null(detached.LedgerToDiscard);

            // (4) the in-flight drain still writes through its grabbed instance.
            drainSpill.Write(1, ChunkRawSize, ChunkBytes(1));
            drainLedger.Commit(1);

            // (5) a straggler drain after the stop is refused, creating nothing.
            Assert.False(backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore? late, out Af2LedgerStore? _));
            Assert.Null(late);
            Assert.Equal(2, Directory.GetFiles(dir, "af2-*").Length);

            // Cleanup closes the handle PRESERVING the bytes; a resume-grade
            // reopen still sees sentinel + drained chunk.
            detached.Release();
            using var reopened = new ChunkSpillStore(dir, Tid, deleteExisting: false);
            Assert.Equal(ChunkBytes(0), reopened.ReadRange(0, PayloadSize));
            Assert.Equal(ChunkBytes(1), reopened.ReadRange(ChunkRawSize, PayloadSize));
            var reloadedLedger = Af2LedgerStore.LoadMostRecent(dir);
            Assert.NotNull(reloadedLedger);
            Assert.Equal(new[] { 0, 1 }, reloadedLedger!.CompletedIndices);
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void ResetDetachHandsLedgerToCleanupWhichDeletesBothFiles()
    {
        string dir = TempRoot();
        try
        {
            var backing = new ResumeBacking();
            Assert.True(backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore spill, out _));
            spill.Write(0, ChunkRawSize, ChunkBytes(0));

            backing.BeginStop();
            ResumeBacking.DetachedPair detached = backing.Detach(preserveResume: false);
            Assert.Same(spill, detached.Spill);
            Assert.NotNull(detached.LedgerToDiscard);

            detached.Release();
            // Reset deletes spill + journal (DiscardTransferFiles covers both).
            Assert.Empty(Directory.GetFiles(dir, "af2-*"));
            // A second release is a safe no-op (no double-dispose surprises).
            detached.Release();
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void ConsumeSuccessfulOnlyUnbindsTheSameSpillInstance()
    {
        string dir = TempRoot();
        try
        {
            // Case 1: the bound pair is consumed — both files go away.
            var backing = new ResumeBacking();
            Assert.True(backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore spill, out Af2LedgerStore ledger));
            spill.Write(0, ChunkRawSize, ChunkBytes(0));
            ledger.Commit(0);
            Assert.Equal(2, Directory.GetFiles(dir, "af2-*").Length);

            backing.ConsumeSuccessful(spill);
            Assert.Null(backing.Spill);
            Assert.Null(backing.Ledger);
            Assert.Null(backing.PendingReverify);
            Assert.Empty(Directory.GetFiles(dir, "af2-*"));

            // Case 2 (P0 audit round 2): a LATE recovery from a superseded
            // generation must be a COMPLETE no-op — a restart already
            // detached the old pair and bound a fresh generation (possibly
            // the same transfer, i.e. the same on-disk files). The stale
            // consume must not discard bytes cleanup still owns, delete the
            // fresh session's journal (断点) or unbind the fresh pair.
            var second = new ResumeBacking();
            Assert.True(second.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore staleSpill, out Af2LedgerStore staleLedger));
            staleSpill.Write(0, ChunkRawSize, ChunkBytes(0));
            staleLedger.Commit(0);
            // Mirror the real stop path: the detached pair's cleanup closes
            // the stale spill handle, preserving its bytes.
            ResumeBacking.DetachedPair detached = second.DetachAll();
            detached.Release();
            Assert.True(second.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore freshSpill, out Af2LedgerStore freshLedger));
            Assert.NotSame(staleSpill, freshSpill);
            Assert.NotSame(staleLedger, freshLedger);

            second.ConsumeSuccessful(staleSpill);
            // The fresh generation is untouched: both instances stay bound
            // and the journal file survives on disk.
            Assert.Same(freshSpill, second.Spill);
            Assert.Same(freshLedger, second.Ledger);
            Assert.Single(Directory.GetFiles(dir, "af2-*.ledger.jsonl"));
            // Positive control: consuming the BOUND instance still works.
            second.ConsumeSuccessful(freshSpill);
            Assert.Null(second.Spill);
            Assert.Null(second.Ledger);
            Assert.Null(second.PendingReverify);
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void LateRecoveryConsumeNeverDestroysFreshSessionCheckpoint()
    {
        // P0 (audit round 2) regression: a late recovery task of the OLD
        // generation publishes "successfully" AFTER a restart bound a fresh
        // generation that resumed the SAME transfer (same on-disk spill and
        // journal paths). ConsumeSuccessful(oldSpill) must not destroy the
        // fresh session's checkpoint: the bound pair and the re-verification
        // set survive, and the journal file stays on disk.
        string dir = TempRoot();
        try
        {
            var backing = new ResumeBacking();
            Assert.True(backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore oldSpill, out Af2LedgerStore oldLedger));
            oldSpill.Write(0, ChunkRawSize, ChunkBytes(0));
            oldLedger.Commit(0);

            // Restart: detach the old generation (cleanup closes the handle,
            // preserving the bytes), then bind the fresh generation with a
            // resumed re-verification set.
            ResumeBacking.DetachedPair detached = backing.DetachAll();
            detached.Release();
            Assert.True(backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore freshSpill, out Af2LedgerStore freshLedger));
            SortedSet<int> freshPending = new() { 0 };
            backing.Attach(freshSpill, freshLedger, freshPending);

            // The late old-generation recovery publishes successfully.
            backing.ConsumeSuccessful(oldSpill);

            // The fresh session's checkpoint is fully intact…
            Assert.Same(freshSpill, backing.Spill);
            Assert.Same(freshLedger, backing.Ledger);
            Assert.Same(freshPending, backing.PendingReverify);
            Assert.Single(Directory.GetFiles(dir, "af2-*.ledger.jsonl"));

            // …while consuming the BOUND instance still works normally.
            backing.ConsumeSuccessful(freshSpill);
            Assert.Null(backing.Spill);
            Assert.Null(backing.Ledger);
            Assert.Null(backing.PendingReverify);
            Assert.Empty(Directory.GetFiles(dir, "af2-*"));
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void ConsumeDurablePairRemovesEverything()
    {
        string dir = TempRoot();
        try
        {
            var backing = new ResumeBacking();
            Assert.True(backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                out ChunkSpillStore spill, out _));
            spill.Write(0, ChunkRawSize, ChunkBytes(0));
            Assert.Equal(2, Directory.GetFiles(dir, "af2-*").Length);

            backing.ConsumeDurablePair();
            Assert.Null(backing.Spill);
            Assert.Null(backing.Ledger);
            Assert.Null(backing.PendingReverify);
            Assert.Empty(Directory.GetFiles(dir, "af2-*"));
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void ConcurrentStopVersusDrainNeverTruncatesOrOrphansPreservedBytes()
    {
        // Stress the real lock topology: the drain side runs its whole
        // TryEnsure→Write→Commit critical section under `ingestLock` (like
        // QrDecodePool.IngestLock + DrainLastChunk), the stop side latches
        // BeginStop first and then detaches under the SAME lock (like
        // StopScanCore). Run enough rounds that the race window is hit.
        const int rounds = 60;
        var failures = 0;
        var gate = new ManualResetSignal();
        for (int round = 0; round < rounds; round++)
        {
            string dir = TempRoot();
            try
            {
                var backing = new ResumeBacking();
                var ingestLock = new object();
                // Seed a preserved pair like a §12 resume would.
                var seedSpill = new ChunkSpillStore(dir, Tid, deleteExisting: false);
                seedSpill.Write(0, ChunkRawSize, ChunkBytes(0));
                var seedLedger = Af2LedgerStore.Create(dir, Tid, ChunkRawSize, RootFrame);
                seedLedger.Commit(0);
                backing.Attach(seedSpill, seedLedger, new SortedSet<int> { 0 });

                int drainRounds = 0;
                Exception? drainError = null;
                var drain = new Thread(() =>
                {
                    try
                    {
                        for (int i = 1; i <= 10_000; i++)
                        {
                            lock (ingestLock)
                            {
                                if (!backing.TryEnsure(dir, Tid, ChunkRawSize, RootFrame,
                                        out ChunkSpillStore spill, out Af2LedgerStore ledger))
                                {
                                    break; // stop latched: abort like OnDecoded does
                                }
                                // Never touch chunk 0: it holds the resume
                                // sentinel this test verifies afterwards.
                                int idx = 1 + i % 1000;
                                spill.Write(idx, ChunkRawSize, ChunkBytes(idx));
                                ledger.Commit(idx);
                                drainRounds++;
                            }
                        }
                    }
                    catch (Exception ex)
                    {
                        drainError = ex;
                    }
                })
                { IsBackground = true };

                var stop = new Thread(() =>
                {
                    gate.Wait();
                    // Small deterministic-ish skew so stop lands mid-drain.
                    Thread.SpinWait(64);
                    backing.BeginStop();
                    ResumeBacking.DetachedPair detached;
                    lock (ingestLock)
                    {
                        detached = backing.Detach(preserveResume: true);
                    }
                    detached.Release();
                })
                { IsBackground = true };

                drain.Start();
                stop.Start();
                gate.Set();
                drain.Join(TimeSpan.FromSeconds(30));
                stop.Join(TimeSpan.FromSeconds(10));
                if (drain.IsAlive || stop.IsAlive)
                {
                    failures++;
                    continue;
                }
                if (drainError is not null)
                {
                    failures++;
                    continue;
                }

                // Invariants:
                //  - the sentinel chunk 0 written by the "resume" survived:
                //    no deleteExisting:true recreation ever touched the file;
                //  - exactly one spill + one journal exist (no orphan copies);
                //  - the journal still parses and holds chunk 0.
                using var reopened = new ChunkSpillStore(dir, Tid, deleteExisting: false);
                if (!EqualBytes(ChunkBytes(0), reopened.ReadRange(0, PayloadSize)))
                {
                    failures++;
                    continue;
                }
                string[] files = Directory.GetFiles(dir, "af2-*");
                if (files.Count(f => f.EndsWith(".partial", StringComparison.Ordinal)) != 1 ||
                    files.Count(f => f.EndsWith(".ledger.jsonl", StringComparison.Ordinal)) != 1)
                {
                    failures++;
                    continue;
                }
                var ledger = Af2LedgerStore.LoadMostRecent(dir);
                if (ledger is null || !ledger.Completed.Contains(0))
                {
                    failures++;
                }
            }
            finally
            {
                try { Directory.Delete(dir, recursive: true); } catch { }
            }
        }
        Assert.Equal(0, failures);
    }

    private static bool EqualBytes(byte[] expected, byte[]? actual) =>
        actual is not null && actual.Length == expected.Length &&
        actual.AsSpan().SequenceEqual(expected);

    /// <summary>Tiny start-gun so drain and stop threads rendezvous.</summary>
    private sealed class ManualResetSignal
    {
        private readonly SemaphoreSlim _sem = new(0, 1);
        public void Set() => _sem.Release();
        public void Wait() => _sem.Wait();
    }
}