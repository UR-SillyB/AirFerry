using System.Text.Json;
using AirFerry.Windows.Scan;
using Xunit;

namespace AirFerry.Windows.Tests;

/// <summary>
/// Verifies ProgressSnapshot parsing against the JSON emitted by
/// <c>cffi.rs::progress_json</c> (identical to <c>jni.rs::progress_json</c>).
/// Ensures the host parses every field the Rust side emits — including the
/// "framesDropped = duplicate + corrupt" convention shared with Kotlin.
/// </summary>
public class ProgressSnapshotTests
{
    // A representative JSON string straight from progress_json's format!.
    private const string SampleJson = """
        {"decoded_symbols":50,"total_symbols":100,"received_symbols":80,
        "frames_seen":120,"frames_duplicate":10,"frames_corrupt":5,
        "decoded_blocks":2,"total_blocks":4,"decoded_fraction":0.5000,
        "loss_ratio":0.1250,"complete":false,"meta_confirmed":true,
        "session_mismatch_streak":0}
        """;

    [Fact]
    public void Parse_UsesLiveProgressAndKeepsLegacyFallback()
    {
        var old = ProgressSnapshot.Parse(SampleJson);
        Assert.Equal(old.ReceivedSymbols, old.UsefulSymbols);
        Assert.Equal(-1, old.FirstMissingChunk);
        var live = ProgressSnapshot.Parse(
            """{"received_symbols":410,"useful_symbols":63,"first_missing_chunk":3}""");
        Assert.Equal(63, live.UsefulSymbols);
        Assert.Equal(3, live.FirstMissingChunk);
    }

    [Fact]
    public void Parse_ReadsAllFields()
    {
        var p = ProgressSnapshot.Parse(SampleJson);
        Assert.Equal(50, p.DecodedSymbols);
        Assert.Equal(100, p.TotalSymbols);
        Assert.Equal(80, p.ReceivedSymbols);
        Assert.Equal(120, p.FramesSeen);
        Assert.Equal(10 + 5, p.FramesDropped); // duplicate + corrupt union.
        Assert.Equal(5, p.FramesCorrupt);
        Assert.Equal(2, p.DecodedBlocks);
        Assert.Equal(4, p.TotalBlocks);
        Assert.Equal(0.5, p.DecodedFraction, precision: 4);
        Assert.Equal(0.125, p.LossRatio, precision: 4);
        Assert.False(p.Complete);
        Assert.True(p.MetaConfirmed);
        Assert.Equal(0, p.SessionMismatchStreak);
    }

    [Fact]
    public void Parse_CompleteFlag_Preserved()
    {
        string json = SampleJson.Replace("\"complete\":false", "\"complete\":true");
        Assert.True(ProgressSnapshot.Parse(json).Complete);
    }

    [Fact]
    public void Parse_MissingOptionalFields_DefaultsGracefully()
    {
        // meta_confirmed and session_mismatch_streak use optBool/optInt in the
        // Kotlin side; the C# parser must tolerate their absence too.
        const string minimal = """
            {"decoded_symbols":0,"total_symbols":0,"received_symbols":0,
            "frames_seen":0,"frames_duplicate":0,"frames_corrupt":0,
            "decoded_blocks":0,"total_blocks":0,"decoded_fraction":0.0,
            "loss_ratio":0.0,"complete":false}
            """;
        var p = ProgressSnapshot.Parse(minimal);
        Assert.False(p.MetaConfirmed);
        Assert.Equal(0, p.SessionMismatchStreak);
    }

    [Fact]
    public void Parse_OutOfRangeCounters_SaturateInsteadOfThrowing()
    {
        // total_symbols is a Rust u32 derived from the attacker-declared
        // ROOT total_raw_size, and frames_seen is a u64. GetInt32/GetInt64
        // would throw here, and this parse runs on the DispatcherTimer tick
        // with no dispatcher-level handler — that is a remote process kill.
        const string hostile = """
            {"decoded_symbols":0,"total_symbols":4294967295,"received_symbols":0,
            "frames_seen":18446744073709551615,"frames_duplicate":0,"frames_corrupt":0,
            "decoded_blocks":0,"total_blocks":0,"decoded_fraction":0.0,
            "loss_ratio":0.0,"complete":false}
            """;
        var p = ProgressSnapshot.Parse(hostile);
        Assert.Equal(int.MaxValue, p.TotalSymbols);
        Assert.Equal(long.MaxValue, p.FramesSeen);
    }

    [Fact]
    public void Parse_DroppedCounterSum_SaturatesInsteadOfWrapping()
    {
        const string hostile = """
            {"decoded_symbols":0,"total_symbols":0,"received_symbols":0,
            "frames_seen":18446744073709551615,
            "frames_duplicate":18446744073709551615,
            "frames_corrupt":18446744073709551615,
            "decoded_blocks":0,"total_blocks":0,"decoded_fraction":0.0,
            "loss_ratio":1.0,"complete":false}
            """;
        var p = ProgressSnapshot.Parse(hostile);
        Assert.Equal(long.MaxValue, p.FramesDropped);
        Assert.Equal(long.MaxValue, p.FramesCorrupt);
    }
}
