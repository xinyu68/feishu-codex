using System;
using System.IO;
using System.Text;
using System.Linq;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

// This executable must still launch Codex while the Electron installation is
// being updated. Never resolve "codex" via PATH (it may name this entry).
internal static class DesktopLink {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern int GetCurrentPackagePath(ref uint size, StringBuilder path);

    const string Family = "OpenAI.Codex_2p2nqsd0c76g0";

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int GetPackagesByPackageFamily(string family, ref uint count,
        [Out] IntPtr[] names, ref uint length, IntPtr buffer);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int GetPackagePathByFullName(string name, ref uint size, StringBuilder path);

    static string Quote(string value) {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { ++slashes; continue; }
            if (c == '"') result.Append('\\', slashes * 2 + 1);
            else result.Append('\\', slashes);
            result.Append(c);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    // A Store update can start the desktop before Feishu has registered again.
    // Resolve the current user's package here, never a path from the last run.
    static string RegisteredPackage() {
        uint count = 0, length = 0;
        const int InsufficientBuffer = 122;
        if (GetPackagesByPackageFamily(Family, ref count, null, ref length, IntPtr.Zero) != InsufficientBuffer || count == 0)
            throw new IOException("Codex package is not registered.");
        var names = new IntPtr[count];
        var buffer = Marshal.AllocHGlobal(checked((int)length * 2));
        try {
            if (GetPackagesByPackageFamily(Family, ref count, names, ref length, buffer) != 0)
                throw new IOException("Codex package registration changed. Please retry.");
            string found = null;
            for (int i = 0; i < count; i++) {
                string name = Marshal.PtrToStringUni(names[i]);
                uint size = 32768;
                var path = new StringBuilder((int)size);
                if (GetPackagePathByFullName(name, ref size, path) != 0 ||
                    !File.Exists(Path.Combine(path.ToString(), @"app\resources\codex.exe"))) continue;
                if (found != null) throw new IOException("Multiple Codex packages are registered.");
                found = path.ToString();
            }
            if (found == null) throw new IOException("Cannot locate the registered Codex CLI.");
            return found;
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    static byte[] Digest(string path) {
        using (var hash = new SHA256Cng())
        using (var file = File.OpenRead(path)) return hash.ComputeHash(file);
    }

    // Detached browser helpers cannot execute WindowsApps files. Cache the CLI
    // and its siblings together, scoped to the immutable Store package version.
    internal static string CachedCli(string root, string package) {
        string source = Path.Combine(package, @"app\resources");
        string cache = Path.Combine(root, "cli-" + Path.GetFileName(package));
        if ((Directory.CreateDirectory(cache).Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Invalid Codex cache directory.");
        foreach (string name in new[] { "codex-code-mode-host.exe", "codex-command-runner.exe",
            "codex-windows-sandbox-setup.exe", "codex-windows-sandbox-service.exe", "rg.exe", "codex.exe" }) {
            var original = new FileInfo(Path.Combine(source, name));
            if (!original.Exists && name != "codex.exe") continue;
            var copy = new FileInfo(Path.Combine(cache, name));
            if (copy.Exists && (copy.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Invalid Codex cache file.");
            if (copy.Exists && copy.Length == original.Length && copy.LastWriteTimeUtc == original.LastWriteTimeUtc) continue;
            string temp = copy.FullName + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try {
                File.Copy(original.FullName, temp);
                if (!Digest(original.FullName).SequenceEqual(Digest(temp))) throw new IOException("Codex CLI copy failed verification.");
                if (copy.Exists) File.Replace(temp, copy.FullName, null);
                else File.Move(temp, copy.FullName);
            } catch (IOException) {
                // Another helper may have published a complete copy first.
                if (!File.Exists(copy.FullName) || !Digest(original.FullName).SequenceEqual(Digest(copy.FullName))) throw;
            } finally { File.Delete(temp); }
        }
        return Path.Combine(cache, "codex.exe");
    }

    static string Resolve(string dir) {
        uint size = 32768;
        var package = new StringBuilder((int)size);
        if (GetCurrentPackagePath(ref size, package) == 0) {
            var candidate = Path.Combine(package.ToString(), @"app\resources\codex.exe");
            if (File.Exists(candidate)) return candidate;
        }
        return CachedCli(new DirectoryInfo(dir).Parent.FullName, RegisteredPackage());
    }

    static int Run(string exe, string[] args) {
        var start = new ProcessStartInfo(exe, string.Join(" ", args.Select(Quote).ToArray()));
        start.UseShellExecute = false;
        start.EnvironmentVariables.Remove("CODEX_CLI_PATH");
        start.EnvironmentVariables.Remove("CODEX_APP_SERVER_WS_URL");
        start.EnvironmentVariables.Remove("CODEX_APP_SERVER_FORCE_CLI");
        using (var child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }
    }

    public static int Main(string[] args) {
        try { return Launch(args); }
        catch (Exception ex) { Console.Error.WriteLine("Feishu Codex: " + ex.Message); return 1; }
    }

    static int Launch(string[] args) {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string cli = Resolve(dir);
        bool primary = args.Contains("app-server") && !args.Contains("--print-startup-config")
            && !args.Any(a => a == "--help" || a == "--version" || a.StartsWith("--listen") || a.StartsWith("--ws-auth"))
            && !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("BROWSER_USE_ACCESS_EXECUTOR_ID"));
        string proxy = Path.Combine(dir,"desktop-link.cjs");
        string node = Path.Combine(dir,"node.exe");
        if (primary && File.Exists(proxy) && File.Exists(node) && File.Exists(Path.Combine(dir,"enabled"))) {
            try {
                int result = Run(node, new string[] { proxy, cli }.Concat(args).ToArray());
                // Only the explicit pre-handshake failure code permits fallback.
                if (result != 78) return result;
            } catch (System.ComponentModel.Win32Exception) {}
        }
        return Run(cli,args);
    }
}
