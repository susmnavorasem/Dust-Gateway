using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Text.RegularExpressions;

namespace DustGatewayTray;

internal sealed class GatewayService
{
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(3) };

    public async Task<bool> IsHealthyAsync(CancellationToken ct = default)
    {
        try
        {
            using var resp = await Http.GetAsync(Paths.HealthUrl, ct).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode) return false;
            var body = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            return body.Contains("\"status\"", StringComparison.OrdinalIgnoreCase)
                   && body.Contains("ok", StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return false;
        }
    }

    public static int? FindListenerPid()
    {
        var psi = new ProcessStartInfo
        {
            FileName = "netstat.exe",
            Arguments = "-ano -p TCP",
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
        };
        using var proc = Process.Start(psi);
        if (proc is null) return null;
        string output = proc.StandardOutput.ReadToEnd();
        proc.WaitForExit(5000);

        foreach (var line in output.Split('\n'))
        {
            var trimmed = line.Trim();
            if (!trimmed.Contains("LISTENING", StringComparison.OrdinalIgnoreCase)) continue;
            if (!trimmed.Contains($":{Paths.Port} ") && !trimmed.Contains($":{Paths.Port}\t")) continue;

            var m = Regex.Match(trimmed,
                @"^TCP\s+" + Regex.Escape(Paths.Host) + @":" + Paths.Port +
                @"\s+\S+\s+LISTENING\s+(\d+)",
                RegexOptions.IgnoreCase);
            if (m.Success && int.TryParse(m.Groups[1].Value, out int pid))
                return pid;
        }
        return null;
    }

    public async Task<bool> StartAsync(int timeoutMs = 15000, CancellationToken ct = default)
    {
        if (FindListenerPid() is not null)
            return await IsHealthyAsync(ct).ConfigureAwait(false);

        if (!File.Exists(Paths.ServerScript))
            throw new FileNotFoundException($"Не найден server.mjs: {Paths.ServerScript}");

        if (Paths.NodeExe is null)
            throw new InvalidOperationException("node.exe не найден. Убедитесь, что Node.js установлен.");

        // Используем cmd /c start /b чтобы детачить процесс от GUI.
        // Это надёжнее чем Process с RedirectStandardOutput,
        // потому что не требует чтения pipe и не блокирует процесс.
        var psi = new ProcessStartInfo
        {
            FileName = "cmd.exe",
            Arguments = $"/c start \"\" /b \"{Paths.NodeExe}\" \"{Paths.ServerScript}\"",
            WorkingDirectory = Paths.GatewayRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = false,
            RedirectStandardError = false,
        };
        psi.Environment["DUST_GATEWAY_HOST"] = Paths.Host;
        psi.Environment["DUST_GATEWAY_PORT"] = Paths.Port.ToString();
        psi.Environment["DUST_GATEWAY_WORKDIR"] = Paths.WorkDir;

        var proc = Process.Start(psi);
        if (proc is null)
            throw new InvalidOperationException("Не удалось запустить gateway process.");

        // Поллим готовность
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            ct.ThrowIfCancellationRequested();
            await Task.Delay(500, ct).ConfigureAwait(false);
            if (await IsHealthyAsync(ct).ConfigureAwait(false))
                return true;
            if (proc.HasExited)
                break;
        }
        return await IsHealthyAsync(ct).ConfigureAwait(false);
    }

    public Task<bool> StopAsync(CancellationToken ct = default)
    {
        return Task.Run(() =>
        {
            int? pid = FindListenerPid();
            if (pid is null) return true;

            try
            {
                using var proc = Process.GetProcessById(pid.Value);
                proc.Kill(entireProcessTree: true);
                proc.WaitForExit(5000);
                return true;
            }
            catch (ArgumentException)
            {
                return true;
            }
            catch
            {
                return false;
            }
        }, ct);
    }

    public async Task<bool> RestartAsync(CancellationToken ct = default)
    {
        await StopAsync(ct).ConfigureAwait(false);
        await Task.Delay(800, ct).ConfigureAwait(false);
        return await StartAsync(15000, ct).ConfigureAwait(false);
    }
}
