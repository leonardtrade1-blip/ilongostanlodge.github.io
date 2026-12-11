using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;

internal static class ComLauncher
{
    private static readonly byte[] Magic = Encoding.ASCII.GetBytes("ILOCOM2\0");

    private sealed class SliceStream : Stream
    {
        private readonly Stream _inner;
        private readonly long _start;
        private readonly long _length;
        private long _pos;

        public SliceStream(Stream inner, long start, long length)
        {
            _inner = inner;
            _start = start;
            _length = length;
            _pos = 0;
            _inner.Seek(_start, SeekOrigin.Begin);
        }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return true; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return _length; } }
        public override long Position
        {
            get { return _pos; }
            set { Seek(value, SeekOrigin.Begin); }
        }

        public override void Flush() { }

        public override int Read(byte[] buffer, int offset, int count)
        {
            long remaining = _length - _pos;
            if (remaining <= 0) return 0;
            int toRead = (int)Math.Min(count, remaining);
            if (_inner.Position != _start + _pos) _inner.Seek(_start + _pos, SeekOrigin.Begin);
            int read = _inner.Read(buffer, offset, toRead);
            _pos += read;
            return read;
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            long next;
            if (origin == SeekOrigin.Begin) next = offset;
            else if (origin == SeekOrigin.Current) next = _pos + offset;
            else next = _length + offset;
            if (next < 0) next = 0;
            if (next > _length) next = _length;
            _pos = next;
            _inner.Seek(_start + _pos, SeekOrigin.Begin);
            return _pos;
        }

        public override void SetLength(long value) { throw new NotSupportedException(); }
        public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
    }

    private static string QuoteArg(string arg)
    {
        if (string.IsNullOrEmpty(arg)) return "\"\"";
        bool needsQuotes = false;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (char.IsWhiteSpace(c) || c == '"') { needsQuotes = true; break; }
        }
        if (!needsQuotes) return arg;
        var sb = new StringBuilder();
        sb.Append('"');
        int slashes = 0;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == '\\') { slashes++; }
            else if (c == '"')
            {
                sb.Append('\\', slashes * 2 + 1);
                sb.Append('"');
                slashes = 0;
            }
            else
            {
                if (slashes > 0) { sb.Append('\\', slashes); slashes = 0; }
                sb.Append(c);
            }
        }
        if (slashes > 0) sb.Append('\\', slashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    private static string EnsureStandaloneExtracted(string selfExePath)
    {
        using (var fs = new FileStream(selfExePath, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (fs.Length < 16) throw new InvalidOperationException("Missing embedded COM runtime overlay.");
            fs.Seek(-16, SeekOrigin.End);
            byte[] footer = new byte[16];
            int totalRead = 0;
            while (totalRead < 16)
            {
                int n = fs.Read(footer, totalRead, 16 - totalRead);
                if (n <= 0) break;
                totalRead += n;
            }
            if (totalRead != 16) throw new InvalidOperationException("Incomplete COM overlay footer.");
            for (int i = 0; i < 8; i++)
            {
                if (footer[8 + i] != Magic[i])
                    throw new InvalidOperationException("Invalid COM runtime overlay signature.");
            }
            long zipOffset = BitConverter.ToInt64(footer, 0);
            long zipLength = (fs.Length - 16) - zipOffset;
            if (zipOffset <= 0 || zipLength <= 0) throw new InvalidOperationException("Corrupt COM runtime bounds.");

            string cacheKey = "v2_" + zipOffset.ToString("x") + "_" + fs.Length.ToString("x");
            string cacheRoot = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "ILONGOSTAN-COM-Runtime"
            );
            string cacheDir = Path.Combine(cacheRoot, cacheKey);
            string cachedExe = Path.Combine(cacheDir, "COM.exe");
            if (File.Exists(cachedExe)) return cachedExe;

            Directory.CreateDirectory(cacheRoot);
            string stageDir = Path.Combine(cacheRoot, cacheKey + ".tmp_" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(stageDir);
            string fullStage = Path.GetFullPath(stageDir) + Path.DirectorySeparatorChar;

            try
            {
                using (var slice = new SliceStream(fs, zipOffset, zipLength))
                using (var zip = new ZipArchive(slice, ZipArchiveMode.Read, true))
                {
                    foreach (ZipArchiveEntry entry in zip.Entries)
                    {
                        string rel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        if (string.IsNullOrEmpty(rel)) continue;
                        string destPath = Path.GetFullPath(Path.Combine(stageDir, rel));
                        if (!destPath.StartsWith(fullStage, StringComparison.OrdinalIgnoreCase)) continue;
                        if (rel.EndsWith(Path.DirectorySeparatorChar.ToString()))
                        {
                            Directory.CreateDirectory(destPath);
                            continue;
                        }
                        string parent = Path.GetDirectoryName(destPath);
                        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                        using (var srcStream = entry.Open())
                        using (var outStream = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.None))
                        {
                            srcStream.CopyTo(outStream, 131072);
                        }
                    }
                }

                if (!File.Exists(cachedExe))
                {
                    try { Directory.Move(stageDir, cacheDir); }
                    catch
                    {
                        if (!File.Exists(cachedExe)) throw;
                    }
                }
            }
            finally
            {
                if (Directory.Exists(stageDir))
                {
                    try { Directory.Delete(stageDir, true); } catch { }
                }
            }

            return cachedExe;
        }
    }

    [STAThread]
    private static int Main()
    {
        string selfPath = Assembly.GetExecutingAssembly().Location;
        string selfDir = Path.GetDirectoryName(selfPath) ?? Environment.CurrentDirectory;

        string[] rawArgs = Environment.GetCommandLineArgs();
        var argBuilder = new StringBuilder();
        bool shouldWait = false;
        for (int i = 1; i < rawArgs.Length; i++)
        {
            if (i > 1) argBuilder.Append(' ');
            argBuilder.Append(QuoteArg(rawArgs[i]));
            if (rawArgs[i].StartsWith("--selftest", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(rawArgs[i], "--wait", StringComparison.OrdinalIgnoreCase))
            {
                shouldWait = true;
            }
        }

        string adjacentExe = Path.Combine(selfDir, "COM-Unpacked", "COM.exe");
        string targetExe = File.Exists(adjacentExe) ? adjacentExe : EnsureStandaloneExtracted(selfPath);

        var psi = new ProcessStartInfo
        {
            FileName = targetExe,
            Arguments = argBuilder.ToString(),
            WorkingDirectory = Path.GetDirectoryName(targetExe) ?? selfDir,
            UseShellExecute = false
        };

        using (var proc = Process.Start(psi))
        {
            if (proc == null) return 1;
            if (shouldWait)
            {
                proc.WaitForExit();
                return proc.ExitCode;
            }
        }
        return 0;
    }
}
