namespace AirFerry.Windows.Scan;

/// <summary>
/// P0 stop/reset race guard for the §12 durable pair — the
/// <see cref="ChunkSpillStore"/> spill, its <see cref="Af2LedgerStore"/>
/// journal and the resumed re-verification set.
/// </summary>
/// <remarks>
/// <para>
/// The historical defect: <c>StopScanCore</c> nulled the spill/ledger fields
/// while holding only the lifecycle gate, so a worker already inside the
/// pool's <c>IngestLock</c> draining a completed chunk re-read the nulled
/// field and its <c>??=</c> fallback constructed a FRESH
/// <see cref="ChunkSpillStore"/> (default <c>deleteExisting: true</c>) —
/// deleting the just-preserved <c>.partial</c> bytes and overwriting the
/// ledger header, and orphaning the old <see cref="System.IO.FileStream"/>.
/// </para>
/// <para>
/// The guard has two halves that work together:
/// <list type="number">
/// <item><see cref="BeginStop"/> latches the stop flag BEFORE the stop path
/// tears anything down, so a drain that reaches <see cref="TryEnsure"/>
/// afterwards refuses to (re)create the pair and aborts instead.</item>
/// <item><see cref="Detach"/> runs under the pool's ingest lock (callers
/// wrap it), strictly mutually exclusive with any in-flight drain, so a
/// detach can never interleave with a drain's create/write.</item>
/// </list>
/// Every detached pair is handed back to the caller exactly once, which owns
/// closing (preserve) or discarding (reset) it — no orphan stream handles.
/// </para>
/// </remarks>
public sealed class ResumeBacking
{
    private readonly object _gate = new();
    private ChunkSpillStore? _spill;
    private Af2LedgerStore? _ledger;
    private SortedSet<int>? _pendingReverify;
    private bool _stopping;

    /// <summary>The live spill instance, or null (thread-safe read).</summary>
    public ChunkSpillStore? Spill { get { lock (_gate) return _spill; } }

    /// <summary>The live ledger instance, or null (thread-safe read).</summary>
    public Af2LedgerStore? Ledger { get { lock (_gate) return _ledger; } }

    /// <summary>Resumed chunk indices awaiting re-verification (thread-safe read).</summary>
    public SortedSet<int>? PendingReverify { get { lock (_gate) return _pendingReverify; } }

    /// <summary>True once <see cref="BeginStop"/> has latched (thread-safe read).</summary>
    public bool Stopping { get { lock (_gate) return _stopping; } }

    /// <summary>
    /// Ingest-thread entry point for the ChunkReady drain: returns the live
    /// pair, creating it on first use of the transfer. The ledger header is
    /// made durable BEFORE a fresh spill constructor may delete stale
    /// same-transfer bytes (creation order matters). Returns
    /// <see langword="false"/> — creating NOTHING — once a stop has latched:
    /// the caller must abort the drain so the preserved durable pair is never
    /// deleted and re-created by a straggler worker.
    /// </summary>
    public bool TryEnsure(string dir, string transferIdHex, int chunkRawSize,
        byte[] rootFrameBytes, out ChunkSpillStore spill, out Af2LedgerStore ledger)
    {
        lock (_gate)
        {
            if (_stopping)
            {
                spill = null!;
                ledger = null!;
                return false;
            }
            _ledger ??= Af2LedgerStore.Create(dir, transferIdHex, chunkRawSize, rootFrameBytes);
            _spill ??= new ChunkSpillStore(dir, transferIdHex);
            spill = _spill;
            ledger = _ledger;
            return true;
        }
    }

    /// <summary>
    /// Attaches the §12-resumed pair (both created with
    /// <c>deleteExisting: false</c> by the caller) together with its resumed
    /// re-verification set. Replaces whatever was bound before.
    /// </summary>
    public void Attach(ChunkSpillStore spill, Af2LedgerStore ledger, SortedSet<int> pendingReverify)
    {
        lock (_gate)
        {
            _spill = spill;
            _ledger = ledger;
            _pendingReverify = pendingReverify;
        }
    }

    /// <summary>
    /// Latches the stop flag. Must be called by the stop path BEFORE
    /// <see cref="Detach"/>: from this point on <see cref="TryEnsure"/>
    /// refuses creation, so no drain can resurrect (and truncate) the
    /// durable pair. Idempotent.
    /// </summary>
    public void BeginStop()
    {
        lock (_gate)
        {
            _stopping = true;
        }
    }

    /// <summary>
    /// Clears a <see cref="BeginStop"/> latch for a fresh session
    /// (explicit restart path). The pair itself must already have been
    /// detached and closed by the caller.
    /// </summary>
    public void Rearm()
    {
        lock (_gate)
        {
            _stopping = false;
        }
    }

    /// <summary>
    /// Unbinds the current pair and hands the instances to the caller
    /// (which owns their disposal). Field semantics mirror the historical
    /// inline code: the spill and the pending set are always unbound; the
    /// ledger stays bound when <paramref name="preserveResume"/> is true (it
    /// remains a resume candidate) and is unbound on an explicit reset.
    /// Callers on the stop path MUST hold the pool's ingest lock so this
    /// cannot interleave with a drain.
    /// </summary>
    public DetachedPair Detach(bool preserveResume)
    {
        lock (_gate)
        {
            var pair = new DetachedPair(_spill, _ledger, _pendingReverify, preserveResume);
            _spill = null;
            _pendingReverify = null;
            if (!preserveResume)
            {
                _ledger = null;
            }
            return pair;
        }
    }

    /// <summary>
    /// Full-unbind variant used by the relock / receiver-swap / restart
    /// paths: unlike <see cref="Detach"/>, the ledger field is unbound too
    /// (its FILES stay on disk as a resume candidate — the caller closes the
    /// spill handle preserving them).
    /// </summary>
    public DetachedPair DetachAll()
    {
        lock (_gate)
        {
            var pair = new DetachedPair(_spill, _ledger, _pendingReverify, true);
            _spill = null;
            _ledger = null;
            _pendingReverify = null;
            return pair;
        }
    }

    /// <summary>
    /// Discards the whole durable pair after a successful publication on the
    /// native-assemble path (the spill instance may never have been bound).
    /// </summary>
    public void ConsumeDurablePair()
    {
        lock (_gate)
        {
            _spill?.Discard();
            _ledger?.Discard();
            _spill = null;
            _ledger = null;
            _pendingReverify = null;
        }
    }

    /// <summary>
    /// Consumes the pair after a SUCCESSFUL publication: deletes the spilled
    /// bytes and the journal.
    /// </summary>
    /// <remarks>
    /// P0 (audit round 2): the consume is gated on the passed spill being the
    /// SAME instance currently bound. A late recovery task from a superseded
    /// generation (stop/relock/restart already detached or replaced the pair)
    /// must not discard the current session's durable pair — the fresh spill
    /// may even share the same on-disk file when the same transfer was resumed,
    /// and the fresh journal IS the new session's 断点. A stale consume is
    /// therefore a complete no-op; the stale generation is owned by whoever
    /// detached it.
    /// </remarks>
    public void ConsumeSuccessful(ChunkSpillStore spilled)
    {
        lock (_gate)
        {
            if (!ReferenceEquals(_spill, spilled))
            {
                return;
            }
            spilled.Discard();
            _spill = null;
            _ledger?.Discard();
            _ledger = null;
            _pendingReverify = null;
        }
    }

    /// <summary>
    /// Drops the re-verification set once every resumed chunk has been
    /// re-verified (or invalidated) after the Manifest arrived.
    /// </summary>
    public void ClearPendingReverify()
    {
        lock (_gate)
        {
            _pendingReverify = null;
        }
    }

    /// <summary>One detached generation of the durable pair.</summary>
    public readonly record struct DetachedPair(
        ChunkSpillStore? Spill,
        Af2LedgerStore? Ledger,
        SortedSet<int>? PendingReverify,
        bool PreserveResume)
    {
        /// <summary>
        /// The ledger handed to cleanup for FILE deletion — only on an
        /// explicit reset (preserve-resume stops keep the journal on disk as
        /// a resume candidate).
        /// </summary>
        public Af2LedgerStore? LedgerToDiscard => PreserveResume ? null : Ledger;

        /// <summary>
        /// Closes the spill handle while preserving the durable backing
        /// (resume path), or deletes spill + journal files (reset path).
        /// Idempotent per instance.
        /// </summary>
        public void Release()
        {
            if (PreserveResume)
            {
                Spill?.ClosePreservingBacking();
            }
            else
            {
                Spill?.Discard();
                Ledger?.DiscardTransferFiles();
            }
        }
    }
}