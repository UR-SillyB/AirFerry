using AirFerry.Windows.Scan;
using Xunit;

namespace AirFerry.Windows.Tests;

/// <summary>
/// A4 durable-location tests: the §12 spill/ledger + pending-recovery roots
/// live under an injectable durable root (production: %LOCALAPPDATA%\AirFerry)
/// instead of %TEMP%, the disposable share export stays in %TEMP%, and the
/// legacy-temp migration moves old durable files without ever touching the
/// share directory or clobbering newer destination files. The P2 tests cover
/// crash-safe cross-volume migration: temp+rename promotion, sweeping of
/// leftover <c>*.migrating.tmp</c> artifacts, and idempotent retries.
/// </summary>
public class DurablePathsTests : IDisposable
{
    public DurablePathsTests()
    {
        DurablePaths.DurableRootOverride = null;
        DurablePaths.LegacyTempRootOverride = null;
        DurablePaths.SimulateCrossVolumeMove = false;
    }

    public void Dispose()
    {
        DurablePaths.DurableRootOverride = null;
        DurablePaths.LegacyTempRootOverride = null;
        DurablePaths.SimulateCrossVolumeMove = false;
    }

    private static string TempRoot()
    {
        string dir = Path.Combine(Path.GetTempPath(), "AirFerry.DurablePathsTests",
            Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    [Fact]
    public void RootIsInjectableAndRecoverySitsUnderIt()
    {
        string temp = TempRoot();
        try
        {
            string fake = Path.Combine(temp, "durable");
            DurablePaths.DurableRootOverride = fake;
            Assert.Equal(fake, DurablePaths.Root);
            Assert.Equal(Path.Combine(fake, "recovery"), DurablePaths.RecoveryRoot);
        }
        finally
        {
            Directory.Delete(temp, recursive: true);
        }
    }

    [Fact]
    public void DefaultRootIsNotTheLegacyTempLocation()
    {
        // Without an override the durable root must differ from the legacy
        // %TEMP%\AirFerry location (that is the entire point of A4) — unless
        // the platform genuinely cannot resolve LocalApplicationData.
        string legacy = DurablePaths.LegacyTempRoot;
        string root = DurablePaths.Root;
        Assert.NotEqual(legacy.TrimEnd(Path.DirectorySeparatorChar),
            root.TrimEnd(Path.DirectorySeparatorChar));
        Assert.EndsWith("AirFerry", root, StringComparison.Ordinal);
        // The disposable share export deliberately stays under %TEMP%.
        Assert.StartsWith(Path.GetTempPath(), DurablePaths.ShareRoot,
            StringComparison.Ordinal);
    }

    [Fact]
    public void MigrationMovesLegacyDurableFilesButNeverShare()
    {
        string temp = TempRoot();
        try
        {
            string legacy = Path.Combine(temp, "legacy-temp");
            string durable = Path.Combine(temp, "local-app-data", "AirFerry");
            DurablePaths.LegacyTempRootOverride = legacy;
            DurablePaths.DurableRootOverride = durable;

            Directory.CreateDirectory(Path.Combine(legacy, "recovery", "stage-1"));
            File.WriteAllText(Path.Combine(legacy, "recovery", "stage-1", "000000.partial"), "x");
            File.WriteAllBytes(Path.Combine(legacy, $"af2-{new string('a', 32)}.partial"), new byte[8]);
            File.WriteAllText(Path.Combine(legacy, $"af2-{new string('b', 32)}.ledger.jsonl"), "{}\n");
            File.WriteAllBytes(Path.Combine(legacy, $"af2-{new string('c', 32)}.tmp"), new byte[4]);
            // The disposable share tree must be left exactly as it was.
            Directory.CreateDirectory(Path.Combine(legacy, "share"));
            File.WriteAllText(Path.Combine(legacy, "share", "keep.txt"), "share");

            int migrated = DurablePaths.MigrateLegacyDurableData();

            Assert.Equal(4, migrated); // 3 af2-* files + 1 recovery stage dir
            Assert.Equal(new byte[8],
                File.ReadAllBytes(Path.Combine(durable, $"af2-{new string('a', 32)}.partial")));
            Assert.True(File.Exists(Path.Combine(durable, "recovery", "stage-1", "000000.partial")));
            Assert.True(File.Exists(Path.Combine(legacy, "share", "keep.txt")));
            // Second run is a no-op (nothing durable left behind).
            Assert.Equal(0, DurablePaths.MigrateLegacyDurableData());
        }
        finally
        {
            Directory.Delete(temp, recursive: true);
        }
    }

    [Fact]
    public void CrossVolumeMoveFallsBackToCopyFlushDelete()
    {
        // P1 (audit round 2): File.Move/Directory.Move cannot span volumes
        // (legacy %TEMP% vs %LOCALAPPDATA% on separate disks). The
        // migration must fall back to a crash-safe copy → flush → delete
        // instead of silently dropping durable data.
        string temp = TempRoot();
        try
        {
            string legacy = Path.Combine(temp, "legacy-temp");
            string durable = Path.Combine(temp, "local-app-data", "AirFerry");
            DurablePaths.LegacyTempRootOverride = legacy;
            DurablePaths.DurableRootOverride = durable;
            DurablePaths.SimulateCrossVolumeMove = true;

            Directory.CreateDirectory(Path.Combine(legacy, "recovery", "stage-1"));
            File.WriteAllText(Path.Combine(legacy, "recovery", "stage-1", "000000.partial"), "x");
            File.WriteAllBytes(Path.Combine(legacy, $"af2-{new string('a', 32)}.partial"), new byte[8]);

            int migrated = DurablePaths.MigrateLegacyDurableData();

            Assert.Equal(2, migrated); // the af2-* file + the recovery stage dir
            Assert.Equal(new byte[8],
                File.ReadAllBytes(Path.Combine(durable, $"af2-{new string('a', 32)}.partial")));
            Assert.Equal("x",
                File.ReadAllText(Path.Combine(durable, "recovery", "stage-1", "000000.partial")));
            // The copy+flush+delete fallback completed: the source file and
            // the stage tree are gone (the empty legacy/recovery container
            // itself stays behind, as in the same-volume path).
            Assert.False(File.Exists(Path.Combine(legacy, $"af2-{new string('a', 32)}.partial")));
            Assert.False(Directory.Exists(Path.Combine(legacy, "recovery", "stage-1")));
        }
        finally
        {
            DurablePaths.SimulateCrossVolumeMove = false;
            Directory.Delete(temp, recursive: true);
        }
    }

    [Fact]
    public void MigrationNeverClobbersNewerDestinationFiles()
    {
        string temp = TempRoot();
        try
        {
            string legacy = Path.Combine(temp, "legacy-temp");
            string durable = Path.Combine(temp, "durable");
            DurablePaths.LegacyTempRootOverride = legacy;
            DurablePaths.DurableRootOverride = durable;

            Directory.CreateDirectory(legacy);
            Directory.CreateDirectory(durable);
            string spillName = $"af2-{new string('d', 32)}.partial";
            File.WriteAllBytes(Path.Combine(legacy, spillName), new byte[] { 1 });
            File.WriteAllBytes(Path.Combine(durable, spillName), new byte[] { 2 });

            int migrated = DurablePaths.MigrateLegacyDurableData();

            Assert.Equal(0, migrated);
            // Destination (newer receive attempt) wins.
            Assert.Equal(new byte[] { 2 }, File.ReadAllBytes(Path.Combine(durable, spillName)));
        }
        finally
        {
            Directory.Delete(temp, recursive: true);
        }
    }

    [Fact]
    public void CrashedMigrationLeftoverTempFileIsSweptAndMigrationCompletes()
    {
        // P2: a crash mid cross-volume copy used to leave a PARTIAL file AT
        // the destination, where the destination-wins rule then skipped the
        // real source forever (a 64 KiB partial would stand in for a
        // complete 8 MiB chunk permanently). The temp+rename fallback keeps
        // the partial copy at <destination>.<guid>.migrating.tmp, which the
        // next migration sweeps before migrating the complete source.
        string temp = TempRoot();
        try
        {
            string legacy = Path.Combine(temp, "legacy-temp");
            string durable = Path.Combine(temp, "local-app-data", "AirFerry");
            DurablePaths.LegacyTempRootOverride = legacy;
            DurablePaths.DurableRootOverride = durable;
            DurablePaths.SimulateCrossVolumeMove = true;

            Directory.CreateDirectory(legacy);
            Directory.CreateDirectory(durable);
            string spillName = $"af2-{new string('e', 32)}.partial";
            byte[] full = new byte[256 * 1024];
            for (int i = 0; i < full.Length; i++)
            {
                full[i] = (byte)(i % 251);
            }
            File.WriteAllBytes(Path.Combine(legacy, spillName), full);
            // Simulate the crashed migration's partial copy (64 KiB of the
            // 256 KiB source) left next to the intended destination.
            byte[] partial = new byte[64 * 1024];
            Array.Fill(partial, (byte)0xAA);
            File.WriteAllBytes(
                Path.Combine(durable, $"{spillName}.{Guid.NewGuid():N}.migrating.tmp"),
                partial);

            int migrated = DurablePaths.MigrateLegacyDurableData();

            Assert.Equal(1, migrated);
            // (a) The COMPLETE bytes arrived at the destination — not the
            // partial, not the stale temp content.
            Assert.Equal(full, File.ReadAllBytes(Path.Combine(durable, spillName)));
            // The cross-volume fallback consumed the source.
            Assert.False(File.Exists(Path.Combine(legacy, spillName)));
            // (b) The leftover temp artifact was swept.
            Assert.Empty(Directory.EnumerateFiles(durable, "*.migrating.tmp"));

            // (c) A second run is idempotent: nothing left to migrate, the
            // destination bytes are untouched, and no new temp artifact
            // appears.
            Assert.Equal(0, DurablePaths.MigrateLegacyDurableData());
            Assert.Equal(full, File.ReadAllBytes(Path.Combine(durable, spillName)));
            Assert.Empty(Directory.EnumerateFiles(durable, "*.migrating.tmp"));
        }
        finally
        {
            DurablePaths.SimulateCrossVolumeMove = false;
            Directory.Delete(temp, recursive: true);
        }
    }

    [Fact]
    public void LeftoverTempDirectoryDoesNotBlockDirectoryMigration()
    {
        // P2: same crash-safety for the recovery stage tree — a leftover
        // <stage>.<guid>.migrating.tmp directory from a crashed copy must
        // neither block nor be mistaken for the real stage migration.
        string temp = TempRoot();
        try
        {
            string legacy = Path.Combine(temp, "legacy-temp");
            string durable = Path.Combine(temp, "local-app-data", "AirFerry");
            DurablePaths.LegacyTempRootOverride = legacy;
            DurablePaths.DurableRootOverride = durable;
            DurablePaths.SimulateCrossVolumeMove = true;

            Directory.CreateDirectory(Path.Combine(legacy, "recovery", "stage-1"));
            File.WriteAllText(
                Path.Combine(legacy, "recovery", "stage-1", "000000.partial"), "payload");
            Directory.CreateDirectory(Path.Combine(durable, "recovery"));
            // Leftover partial temp tree from a crashed directory migration.
            string stale = Path.Combine(
                durable, "recovery", $"stage-1.{Guid.NewGuid():N}.migrating.tmp");
            Directory.CreateDirectory(stale);
            File.WriteAllText(Path.Combine(stale, "half-written"), "x");

            int migrated = DurablePaths.MigrateLegacyDurableData();

            Assert.Equal(1, migrated); // the recovery stage dir
            // The real stage tree migrated completely ...
            Assert.Equal("payload", File.ReadAllText(
                Path.Combine(durable, "recovery", "stage-1", "000000.partial")));
            Assert.False(Directory.Exists(Path.Combine(legacy, "recovery", "stage-1")));
            // ... the leftover temp tree was swept ...
            Assert.Empty(Directory.EnumerateDirectories(
                Path.Combine(durable, "recovery")).Where(d =>
                    Path.GetFileName(d).EndsWith(".migrating.tmp",
                        StringComparison.Ordinal)));
            // ... and a second run is idempotent.
            Assert.Equal(0, DurablePaths.MigrateLegacyDurableData());
            Assert.Equal("payload", File.ReadAllText(
                Path.Combine(durable, "recovery", "stage-1", "000000.partial")));
        }
        finally
        {
            DurablePaths.SimulateCrossVolumeMove = false;
            Directory.Delete(temp, recursive: true);
        }
    }

    [Fact]
    public void MigrationNeverMistakesMigratingTempFileForRealData()
    {
        // Defensive P2 rule: a *{MigratingSuffix} entry is a temp artifact,
        // never a valid migrated file — even if one somehow sits in the
        // legacy scan root, it must not be moved as if it were data.
        string temp = TempRoot();
        try
        {
            string legacy = Path.Combine(temp, "legacy-temp");
            string durable = Path.Combine(temp, "durable");
            DurablePaths.LegacyTempRootOverride = legacy;
            DurablePaths.DurableRootOverride = durable;
            Directory.CreateDirectory(legacy);

            string stray =
                $"af2-{new string('f', 32)}.partial.{Guid.NewGuid():N}.migrating.tmp";
            File.WriteAllBytes(Path.Combine(legacy, stray), new byte[1024]);

            Assert.Equal(0, DurablePaths.MigrateLegacyDurableData());
            Assert.False(File.Exists(Path.Combine(durable, stray)));
            Assert.True(File.Exists(Path.Combine(legacy, stray))); // left untouched
        }
        finally
        {
            Directory.Delete(temp, recursive: true);
        }
    }

    [Fact]
    public void MigrationIsSilentWhenLegacyRootIsAbsent()
    {
        string temp = TempRoot();
        try
        {
            DurablePaths.LegacyTempRootOverride = Path.Combine(temp, "missing");
            DurablePaths.DurableRootOverride = Path.Combine(temp, "durable");
            Assert.Equal(0, DurablePaths.MigrateLegacyDurableData());
            Assert.False(Directory.Exists(Path.Combine(temp, "durable")));
        }
        finally
        {
            Directory.Delete(temp, recursive: true);
        }
    }
}