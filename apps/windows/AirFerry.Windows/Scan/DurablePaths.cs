using System.IO;

namespace AirFerry.Windows.Scan;

/// <summary>
/// Canonical durable-data locations (audit item A4). The §12 spill/ledger
/// pairs and the pending-recovery stage tree must survive reboots and
/// %TEMP% janitorial sweeps, so they live under
/// <c>%LOCALAPPDATA%\AirFerry</c> instead of the old <c>%TEMP%\AirFerry</c>.
/// <c>%TEMP%\AirFerry\share</c> stays where it was — share exports are
/// disposable by design.
/// </summary>
/// <remarks>
/// <see cref="DurableRootOverride"/> keeps the locations injectable so unit
/// tests (and any future portable-install scenario) can redirect everything
/// to a temp directory without touching the user profile.
/// </remarks>
public static class DurablePaths
{
    /// <summary>
    /// P2: suffix of the same-volume temp artifacts used by the crash-safe
    /// cross-volume migration fallback (TryCopyFileWithFlush /
    /// TryCopyDirectoryWithFlush). Partial copies land in a temp sibling and
    /// are promoted by a same-volume rename only after a full flush, so a
    /// crash can at most leave a <c>*.migrating.tmp</c> artifact behind —
    /// swept by the next migration — never a partial file at the real
    /// destination.
    /// </summary>
    internal const string MigratingSuffix = ".migrating.tmp";

    /// <summary>Test/portability hook: overrides <see cref="Root"/>.</summary>
    internal static string? DurableRootOverride { get; set; }

    /// <summary>Test hook: overrides the migration source <see cref="LegacyTempRoot"/>.</summary>
    internal static string? LegacyTempRootOverride { get; set; }

    /// <summary>
    /// P1 test hook: makes the migration's <see cref="File.Move"/> /
    /// <see cref="Directory.Move"/> calls fail with the same IOException a
    /// real cross-volume move throws, so the copy+flush+delete fallback is
    /// exercised on same-volume test hosts (Windows/macOS/Linux CI cannot
    /// reliably mount a second volume).
    /// </summary>
    internal static bool SimulateCrossVolumeMove { get; set; }

    /// <summary>Durable root: <c>%LOCALAPPDATA%\AirFerry</c> (fallback: temp).</summary>
    public static string Root => DurableRootOverride ??
        (TryGetLocalApplicationData(out string local)
            ? Path.Combine(local, "AirFerry")
            : Path.Combine(Path.GetTempPath(), "AirFerry"));

    /// <summary>Pending-recovery stage root under the durable root.</summary>
    public static string RecoveryRoot => Path.Combine(Root, "recovery");

    /// <summary>Pre-A4 durable location (<c>%TEMP%\AirFerry</c>), migration source.</summary>
    public static string LegacyTempRoot => LegacyTempRootOverride ??
        Path.Combine(Path.GetTempPath(), "AirFerry");

    /// <summary>Disposable share-export root — deliberately stays in %TEMP%.</summary>
    public static string ShareRoot => Path.Combine(Path.GetTempPath(), "AirFerry", "share");

    private static bool TryGetLocalApplicationData(out string path)
    {
        try
        {
            path = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return !string.IsNullOrEmpty(path);
        }
        catch (Exception ex) when (ex is ArgumentException or PlatformNotSupportedException
            or InvalidOperationException)
        {
            path = string.Empty;
            return false;
        }
    }

    /// <summary>
    /// Best-effort one-time migration of durable files left in the legacy
    /// <c>%TEMP%\AirFerry</c> location: <c>af2-*</c> spill/ledger/tmp files
    /// and the <c>recovery</c> stage tree move to <see cref="Root"/>; the
    /// disposable <c>share</c> directory is left untouched. Existing files at
    /// the destination win (a newer receive attempt owns them). P2: leftover
    /// <c>*{MigratingSuffix}</c> temp artifacts from a prior crashed
    /// cross-volume migration are swept from the target root first, and a
    /// <c>{MigratingSuffix}</c> entry is never mistaken for migratable data.
    /// Returns the number of migrated entries. Never throws.
    /// </summary>
    public static int MigrateLegacyDurableData()
    {
        try
        {
            string legacy = LegacyTempRoot;
            string root = Root;
            if (string.Equals(legacy, root, StringComparison.Ordinal))
            {
                return 0;
            }
            // P2: sweep stale temp artifacts from a prior crashed
            // cross-volume migration BEFORE anything else — even when the
            // legacy source is already gone — so they neither accumulate on
            // disk nor shadow real data. Never creates the root.
            SweepMigratingTemp(root);
            if (!Directory.Exists(legacy))
            {
                return 0;
            }
            Directory.CreateDirectory(root);
            int migrated = 0;

            foreach (string file in Directory.EnumerateFiles(legacy, "af2-*"))
            {
                if (IsMigratingTemp(Path.GetFileName(file)))
                {
                    continue; // defensive: a temp artifact is never data
                }
                if (TryMoveFile(file, Path.Combine(root, Path.GetFileName(file))))
                {
                    migrated++;
                }
            }

            string legacyRecovery = Path.Combine(legacy, "recovery");
            if (Directory.Exists(legacyRecovery))
            {
                string targetRecovery = Path.Combine(root, "recovery");
                Directory.CreateDirectory(targetRecovery);
                foreach (string stage in Directory.EnumerateDirectories(legacyRecovery))
                {
                    if (IsMigratingTemp(Path.GetFileName(stage)))
                    {
                        continue; // defensive: a temp artifact is never data
                    }
                    if (TryMoveDirectory(stage,
                            Path.Combine(targetRecovery, Path.GetFileName(stage))))
                    {
                        migrated++;
                    }
                }
                // Leftover loose files (if any) follow the same rule.
                foreach (string file in Directory.EnumerateFiles(legacyRecovery))
                {
                    if (IsMigratingTemp(Path.GetFileName(file)))
                    {
                        continue; // defensive: a temp artifact is never data
                    }
                    if (TryMoveFile(file, Path.Combine(targetRecovery, Path.GetFileName(file))))
                    {
                        migrated++;
                    }
                }
            }
            return migrated;
        }
        catch
        {
            // Migration is an optimization, never a startup requirement.
            return 0;
        }
    }

    private static bool TryMoveFile(string source, string destination)
    {
        try
        {
            if (File.Exists(destination))
            {
                return false; // destination wins; the legacy copy is stale
            }
            if (SimulateCrossVolumeMove)
            {
                // Test hook: raise the exact IOException a real cross-volume
                // File.Move throws, so the fallback path below is what runs.
                throw new IOException(
                    "The file cannot be moved to a different drive. (simulated)");
            }
            File.Move(source, destination);
            return true;
        }
        catch (IOException ex)
        {
            // P1 (audit round 2): File.Move cannot span volumes (e.g. legacy
            // %TEMP% and %LOCALAPPDATA% on different disks). Durable data
            // must not be silently dropped — fall back to a crash-safe
            // copy → flush → delete and leave a debug trail.
            System.Diagnostics.Debug.WriteLine(
                $"[DurablePaths] move {source} → {destination} failed " +
                $"({ex.Message}); falling back to copy+flush+delete");
            return TryCopyFileWithFlush(source, destination);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine(
                $"[DurablePaths] move {source} → {destination} failed: {ex.Message}");
            return false;
        }
    }

    private static bool TryMoveDirectory(string source, string destination)
    {
        try
        {
            if (Directory.Exists(destination))
            {
                return false;
            }
            if (SimulateCrossVolumeMove)
            {
                throw new IOException(
                    "The directory cannot be moved to a different drive. (simulated)");
            }
            Directory.Move(source, destination);
            return true;
        }
        catch (IOException ex)
        {
            // P1: same cross-volume fallback as <see cref="TryMoveFile"/> —
            // recursive copy with per-file flush, then source deletion.
            System.Diagnostics.Debug.WriteLine(
                $"[DurablePaths] directory move {source} → {destination} failed " +
                $"({ex.Message}); falling back to recursive copy+flush+delete");
            return TryCopyDirectoryWithFlush(source, destination);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine(
                $"[DurablePaths] directory move {source} → {destination} failed: {ex.Message}");
            return false;
        }
    }

    /// <summary>
    /// Crash-safe cross-volume file fallback (P2): copy into a same-volume
    /// temp sibling <c>{destination}.{guid}{MigratingSuffix}</c>, flush to
    /// disk, then promote atomically with
    /// <c>File.Move(temp, destination, overwrite: false)</c> — a same-volume
    /// rename that can never expose a partially copied file at the real
    /// destination. A power loss / crash mid-copy leaves at most the temp
    /// file behind, which the next migration sweeps
    /// (<see cref="SweepMigratingTemp"/>); the destination-wins rule can no
    /// longer mistake a 64 KiB partial for a completed 8 MiB migration.
    /// <c>overwrite: false</c> keeps destination-wins under races too: if a
    /// newer receive attempt creates the destination meanwhile, the move
    /// throws IOException, only the temp file is deleted and an existing
    /// destination is NEVER touched. Source deletion is best-effort: a
    /// failure leaves a stale legacy duplicate that the destination-wins
    /// rule ignores on the next run.
    /// </summary>
    private static bool TryCopyFileWithFlush(string source, string destination)
    {
        string tempPath = $"{destination}.{Guid.NewGuid():N}{MigratingSuffix}";
        try
        {
            using (FileStream input = File.OpenRead(source))
            using (FileStream output = new FileStream(tempPath, FileMode.CreateNew,
                       FileAccess.Write, FileShare.None, bufferSize: 64 * 1024,
                       FileOptions.WriteThrough))
            {
                input.CopyTo(output);
                output.Flush(flushToDisk: true);
            }
            // Atomic promotion (same-volume rename). Throws IOException if
            // the destination exists (created meanwhile) — destination-wins.
            File.Move(tempPath, destination, overwrite: false);
        }
        catch (Exception ex)
        {
            // Delete ONLY the temp copy — never the destination, which may
            // belong to a newer receive attempt or predate this migration.
            TrySilentlyDeleteFile(tempPath);
            System.Diagnostics.Debug.WriteLine(
                $"[DurablePaths] cross-volume copy {source} → {destination} " +
                $"failed: {ex.Message}");
            return false;
        }
        try
        {
            File.Delete(source);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine(
                $"[DurablePaths] copied {source} → {destination} but source " +
                $"delete failed (stale duplicate left behind): {ex.Message}");
        }
        return true;
    }

    /// <summary>
    /// Crash-safe cross-volume directory fallback (P2): recursively copy
    /// every file with a per-file flush into a same-volume temp sibling
    /// <c>{destination}.{guid}{MigratingSuffix}</c>, then promote atomically
    /// with <c>Directory.Move(temp, destination)</c>, which fails if the
    /// destination exists. A crash mid-copy leaves at most the temp tree
    /// behind, which the next migration sweeps — the real destination is
    /// never left partial and never deleted. Source deletion is best-effort:
    /// a failure leaves a stale legacy duplicate that the destination-wins
    /// rule ignores on the next run.
    /// </summary>
    private static bool TryCopyDirectoryWithFlush(string source, string destination)
    {
        string tempDir = $"{destination}.{Guid.NewGuid():N}{MigratingSuffix}";
        try
        {
            Directory.CreateDirectory(tempDir);
            CopyDirectoryContentsWithFlush(source, tempDir);
            // Atomic promotion (same-volume rename). Throws IOException if
            // the destination exists (created meanwhile) — destination-wins.
            Directory.Move(tempDir, destination);
        }
        catch (Exception ex)
        {
            // Delete ONLY the temp tree — never an existing destination.
            TrySilentlyDeleteDirectory(tempDir);
            System.Diagnostics.Debug.WriteLine(
                $"[DurablePaths] cross-volume directory copy {source} → " +
                $"{destination} failed: {ex.Message}");
            return false;
        }
        try
        {
            Directory.Delete(source, recursive: true);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine(
                $"[DurablePaths] copied directory {source} → {destination} but " +
                $"source delete failed (stale duplicate left behind): {ex.Message}");
        }
        return true;
    }

    private static void CopyDirectoryContentsWithFlush(string source, string destination)
    {
        foreach (string file in Directory.EnumerateFiles(source))
        {
            string target = Path.Combine(destination, Path.GetFileName(file));
            using (FileStream input = File.OpenRead(file))
            using (FileStream output = new FileStream(target, FileMode.CreateNew,
                       FileAccess.Write, FileShare.None, bufferSize: 64 * 1024,
                       FileOptions.WriteThrough))
            {
                input.CopyTo(output);
                output.Flush(flushToDisk: true);
            }
        }
        foreach (string dir in Directory.EnumerateDirectories(source))
        {
            string targetSubDir = Path.Combine(destination, Path.GetFileName(dir));
            Directory.CreateDirectory(targetSubDir);
            CopyDirectoryContentsWithFlush(dir, targetSubDir);
        }
    }

    /// <summary>True if <paramref name="name"/> names a (possibly stale)
    /// temp artifact of a migration: <c>*{MigratingSuffix}</c>.</summary>
    private static bool IsMigratingTemp(string name) =>
        name.EndsWith(MigratingSuffix, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// P2: best-effort sweep of leftover <c>*{MigratingSuffix}</c> files and
    /// directories from a prior crashed cross-volume migration. The copy+
    /// rename fallback creates temp siblings next to the intended
    /// destination, i.e. directly under <paramref name="root"/> and under
    /// its <c>recovery</c> subdirectory — exactly the two levels swept here.
    /// Never throws and never touches entries without the temp suffix. Does
    /// not create <paramref name="root"/> if it is missing.
    /// </summary>
    private static void SweepMigratingTemp(string root)
    {
        try
        {
            SweepMigratingTempAt(root);
            SweepMigratingTempAt(Path.Combine(root, "recovery"));
        }
        catch
        {
            // Janitorial only: a failure here must never break migration.
        }
    }

    private static void SweepMigratingTempAt(string directory)
    {
        if (!Directory.Exists(directory))
        {
            return;
        }
        // Materialize before deleting: enumeration and deletion must not
        // observe each other.
        foreach (string file in Directory
                     .EnumerateFiles(directory, $"*{MigratingSuffix}").ToList())
        {
            TrySilentlyDeleteFile(file);
        }
        foreach (string dir in Directory.EnumerateDirectories(directory).ToList())
        {
            if (IsMigratingTemp(Path.GetFileName(dir)))
            {
                TrySilentlyDeleteDirectory(dir);
            }
        }
    }

    private static void TrySilentlyDeleteFile(string path)
    {
        try { File.Delete(path); }
        catch { /* best effort after an already-failing copy */ }
    }

    private static void TrySilentlyDeleteDirectory(string path)
    {
        try { Directory.Delete(path, recursive: true); }
        catch { /* best effort after an already-failing copy */ }
    }
}