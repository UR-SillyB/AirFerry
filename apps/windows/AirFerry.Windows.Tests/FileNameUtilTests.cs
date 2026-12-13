using System.Reflection;
using AirFerry.Windows.Bundle;
using Xunit;

namespace AirFerry.Windows.Tests;

/// <summary>
/// Verifies the filename sanitizer. Mirrors Android's <c>FileNameUtil.kt</c>
/// tests, plus Windows-specific cases (reserved device names, trailing dots)
/// that the Windows version handles additionally.
/// </summary>
public class FileNameUtilTests
{
    [Fact]
    public void Sanitize_StripsOnlyIllegalChars_KeepsSpacesAndCjk()
    {
        // Spaces, full-width punctuation, and CJK (incl. extension) are kept.
        Assert.Equal("报告 2024.docx", FileNameUtil.Sanitize("报告 2024.docx"));
        Assert.Equal("𠀀𠀁.dat", FileNameUtil.Sanitize("𠀀𠀁.dat")); // CJK Ext B
    }

    [Fact]
    public void Sanitize_StripsIllegalChars()
    {
        // Reduces to the final path component first, then strips illegal chars.
        // So "a/b" → base is "b" (slash stripped), not "a_b".
        Assert.Equal("b", FileNameUtil.Sanitize("a/b"));
        Assert.Equal("b", FileNameUtil.Sanitize("a\\b"));
        Assert.Equal("a_b", FileNameUtil.Sanitize("a:b"));
        Assert.Equal("a_b", FileNameUtil.Sanitize("a*b"));
        Assert.Equal("a_b", FileNameUtil.Sanitize("a\"b"));
        Assert.Equal("a_b", FileNameUtil.Sanitize("a|b"));
    }

    [Fact]
    public void Sanitize_ReducesToFinalPathComponent()
    {
        Assert.Equal("traverse", FileNameUtil.Sanitize("../../etc/traverse"));
        Assert.Equal("traverse", FileNameUtil.Sanitize("C:\\Windows\\traverse"));
    }

    [Fact]
    public void SanitizeRelativePath_PreservesSafeHierarchyAndDropsTraversal()
    {
        Assert.Equal("目录/子目录/报告 2026.txt",
            FileNameUtil.SanitizeRelativePath("目录/子目录/报告 2026.txt"));
        Assert.Equal("escape/a_b.txt",
            FileNameUtil.SanitizeRelativePath("../escape/a:b.txt"));
    }

    [Fact]
    public void UniqueRelativeTarget_CreatesNestedDirectorySafely()
    {
        string root = Path.Combine(Path.GetTempPath(), "AirFerry.FileNameUtilTests",
            Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            string target = FileNameUtil.UniqueRelativeTarget(root, "a/b/report.txt");
            Assert.Equal(Path.Combine(root, "a", "b", "report.txt"), target);
            Assert.True(Directory.Exists(Path.Combine(root, "a", "b")));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void UniqueTarget_TreatsSameNamedDirectoriesAsCollisions()
    {
        string root = Path.Combine(Path.GetTempPath(), "AirFerry.FileNameUtilTests",
            Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "report.txt"));
            Directory.CreateDirectory(Path.Combine(root, "report(1).txt"));

            Assert.Equal(
                Path.Combine(root, "report(2).txt"),
                FileNameUtil.UniqueTarget(root, "report.txt"));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void UniqueRelativeTarget_RejectsSymlinkedParentDirectory()
    {
        if (OperatingSystem.IsWindows())
        {
            // Creating a Windows symlink requires Developer Mode or an
            // elevated test process. The production check uses the same
            // ReparsePoint attribute for symlinks and junctions.
            return;
        }
        string sandbox = Path.Combine(Path.GetTempPath(), "AirFerry.FileNameUtilTests",
            Guid.NewGuid().ToString("N"));
        string root = Path.Combine(sandbox, "root");
        string outside = Path.Combine(sandbox, "outside");
        Directory.CreateDirectory(root);
        Directory.CreateDirectory(outside);
        string link = Path.Combine(root, "escape");
        Directory.CreateSymbolicLink(link, outside);
        try
        {
            Assert.Throws<IOException>(() =>
                FileNameUtil.UniqueRelativeTarget(root, "escape/stolen.txt"));
            Assert.False(File.Exists(Path.Combine(outside, "stolen.txt")));
        }
        finally
        {
            Directory.Delete(link);
            Directory.Delete(sandbox, recursive: true);
        }
    }

    [Fact]
    public void UniqueTarget_TreatsDanglingSymlinkAsOccupied()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }
        string root = Path.Combine(Path.GetTempPath(), "AirFerry.FileNameUtilTests",
            Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        string link = Path.Combine(root, "report.txt");
        File.CreateSymbolicLink(link, Path.Combine(root, "missing-target"));
        try
        {
            Assert.Equal(
                Path.Combine(root, "report(1).txt"),
                FileNameUtil.UniqueTarget(root, "report.txt"));
        }
        finally
        {
            File.Delete(link);
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void Sanitize_DropsLeadingDots()
    {
        Assert.Equal("hidden", FileNameUtil.Sanitize(".hidden"));
        Assert.Equal("hidden", FileNameUtil.Sanitize("....hidden"));
    }

    [Fact]
    public void Sanitize_DropsWindowsTrailingDotsAndSpaces()
    {
        Assert.Equal("report.txt", FileNameUtil.Sanitize("report.txt..."));
        Assert.Equal("report", FileNameUtil.Sanitize("report.   "));
        Assert.Equal("received_file", FileNameUtil.Sanitize("...   "));
    }

    [Fact]
    public void Sanitize_BlankFallsBackToReceivedFile()
    {
        Assert.Equal("received_file", FileNameUtil.Sanitize(""));
        Assert.Equal("received_file", FileNameUtil.Sanitize("///"));
        Assert.Equal("received_file", FileNameUtil.Sanitize("..."));
    }

    [Fact]
    public void Sanitize_TruncatesTo200Chars()
    {
        string longName = new string('A', 300);
        string result = FileNameUtil.Sanitize(longName);
        Assert.Equal(200, result.Length);
    }

    [Fact]
    public void Sanitize_DoesNotSplitSurrogatePair()
    {
        // 199 'A's + a CJK Ext B char (surrogate pair) = length 201. Truncating
        // to 200 lands right between the high and low surrogate; the sanitizer
        // must back up one so the pair is dropped whole, not split.
        string name = new string('A', 199) + "𠀀";
        string result = FileNameUtil.Sanitize(name);
        Assert.Equal(199, result.Length); // back up from 200 to drop the lone high surrogate.
        Assert.All(result, c => Assert.Equal('A', c));
        Assert.False(char.IsLowSurrogate(result[^1]));
    }

    [Fact]
    public void Sanitize_NeutralizesWindowsReservedNames()
    {
        // CON, PRN, AUX, NUL get a trailing "_".
        Assert.Equal("CON_", FileNameUtil.Sanitize("CON"));
        Assert.Equal("PRN_", FileNameUtil.Sanitize("PRN"));
        Assert.Equal("AUX_", FileNameUtil.Sanitize("AUX"));
        Assert.Equal("NUL_", FileNameUtil.Sanitize("NUL"));
        // Case-insensitive.
        Assert.Equal("con_", FileNameUtil.Sanitize("con"));
        // COM1-9 / LPT1-9.
        Assert.Equal("COM1_", FileNameUtil.Sanitize("COM1"));
        Assert.Equal("LPT9_", FileNameUtil.Sanitize("LPT9"));
        // Even with an extension, Win32 treats CON.txt as the CON device.
        Assert.Equal("CON_.txt", FileNameUtil.Sanitize("CON.txt"));
        // Non-reserved names pass through.
        Assert.Equal("normal.txt", FileNameUtil.Sanitize("normal.txt"));
        // COM10+ are NOT reserved (only COM1-9).
        Assert.Equal("COM10", FileNameUtil.Sanitize("COM10"));
        Assert.Equal("COM0", FileNameUtil.Sanitize("COM0"));
    }

    [Theory]
    [InlineData("notes.txt", true)]
    [InlineData("readme.MD", true)]
    [InlineData("notes.md", true)]
    [InlineData("data.json", false)]
    [InlineData("page.html", false)]
    [InlineData("path/to/code.rs", false)]
    [InlineData("notes.markdown", false)]
    [InlineData("photo.png", false)]
    [InlineData("archive.zip", false)]
    [InlineData("noext", false)]
    [InlineData(".gitignore", false)]
    public void IsTextLikeName_OnlyPlainTxtMd(string name, bool expected)
    {
        Assert.Equal(expected, FileNameUtil.IsTextLikeName(name));
    }

    [Fact]
    public void DecodeUtf8Strict_AcceptsValidUtf8()
    {
        byte[] bytes = System.Text.Encoding.UTF8.GetBytes("你好 AirFerry");
        Assert.Equal("你好 AirFerry", FileNameUtil.DecodeUtf8Strict(bytes));
    }

    [Fact]
    public void DecodeUtf8Strict_RejectsInvalidUtf8()
    {
        // Lone continuation byte — invalid UTF-8.
        byte[] bad = [0x80, 0x41];
        Assert.Null(FileNameUtil.DecodeUtf8Strict(bad));
    }

    [Fact]
    public void DecodeUtf8Strict_RejectsOversize()
    {
        byte[] big = new byte[FileNameUtil.MaxTextUiBytes + 1];
        // Fill with valid ASCII so only the size gate trips.
        Array.Fill(big, (byte)'a');
        Assert.Null(FileNameUtil.DecodeUtf8Strict(big));
        Assert.False(FileNameUtil.FitsTextUi(big.LongLength));
        Assert.True(FileNameUtil.FitsTextUi(FileNameUtil.MaxTextUiBytes));
    }

    [Fact]
    public void PathOccupied_LongPath_RethrowsPathTooLong_InsteadOfTreatingItAsOccupied()
    {
        // P2-2 regression: PathOccupied's catch-all used to swallow
        // PathTooLongException as "occupied", so UniqueTarget's "(N)" suffix
        // loop spun 10,000 times (every candidate equally too long) and
        // reported the misleading "目标目录同名文件过多" instead of failing
        // immediately with the real cause. File.GetAttributes raises
        // PathTooLongException for over-long paths on every platform (the
        // test host has no longPathAware manifest on Windows; Unix maps
        // ENAMETOOLONG), and the helper must propagate it, not mask it.
        // Probed via reflection so the assertion does not depend on the
        // (platform-specific) path-length behaviour of Path.GetFullPath /
        // IsWithin along the UniqueTarget route.
        MethodInfo probe = typeof(FileNameUtil).GetMethod(
            "PathOccupied", BindingFlags.NonPublic | BindingFlags.Static)!;

        string sandbox = Path.Combine(Path.GetTempPath(), "AirFerry.FileNameUtilTests",
            Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(sandbox);
        try
        {
            // Sanity: the private helper is reachable and a plain absent path
            // still reads as free.
            Assert.False((bool)probe.Invoke(null, [Path.Combine(sandbox, "absent.txt")])!);

            // Exceed both Unix PATH_MAX (4096) and Win32 extended-length
            // limit (32767) while keeping each component <= 255 chars so every
            // platform raises PathTooLongException in File.GetAttributes.
            string deep = string.Join(
                Path.DirectorySeparatorChar,
                Enumerable.Repeat(new string('a', 200), 200));
            string overLong = Path.Combine(Path.GetTempPath(), deep, "x.txt");
            TargetInvocationException wrapped = Assert.Throws<TargetInvocationException>(
                () => probe.Invoke(null, [overLong]));
            Assert.IsType<PathTooLongException>(wrapped.InnerException);
        }
        finally
        {
            Directory.Delete(sandbox, recursive: true);
        }
    }
}
