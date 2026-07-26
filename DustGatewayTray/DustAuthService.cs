using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace DustGatewayTray;

/// <summary>
/// Результат проверки статуса аутентификации.
/// </summary>
internal sealed record AuthStatus(bool Authenticated, string? User, string? Email, string? Workspace, string? Role)
{
    public static AuthStatus NotAuthenticated => new(false, null, null, null, null);

    public string Describe() =>
        Authenticated
            ? $"Аутентифицирован: {User ?? "?"}" + (Workspace is null ? "" : $" ({Workspace})")
            : "Не аутентифицирован";
}

/// <summary>
/// Делегирует вход/выход/статус локальному dust CLI (Device Code flow + keychain).
/// </summary>
internal sealed class DustAuthService
{
    private static readonly Regex AnsiRegex =
        new(@"\x1B\[[0-9;?]*[ -/]*[@-~]", RegexOptions.Compiled);

    private static string StripAnsi(string s) => AnsiRegex.Replace(s, string.Empty);

    /// <summary>
    /// Запускает dust.cmd с указанными аргументами, возвращает (exitCode, stdout+stderr).
    /// </summary>
    private static async Task<(int Code, string Output)> RunDustAsync(
        string arguments, int timeoutMs, CancellationToken ct)
    {
        if (!File.Exists(Paths.DustCmd))
            throw new FileNotFoundException($"Не найден dust CLI: {Paths.DustCmd}");

        var psi = new ProcessStartInfo
        {
            FileName = "cmd.exe",
            // /c "" "path" args "" — безопасно для путей с пробелами
            Arguments = $"/c \"\"{Paths.DustCmd}\" {arguments}\"",
            WorkingDirectory = Paths.GatewayRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        // Отключаем авто-обновление/телеметрию для скорости и предсказуемости
        psi.Environment["DUST_CLI_DISABLE_UPDATE_CHECK"] = "1";
        psi.Environment["NO_COLOR"] = "1";
        psi.Environment["CI"] = "1";

        using var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
        var sb = new StringBuilder();
        proc.OutputDataReceived += (_, e) => { if (e.Data != null) sb.AppendLine(e.Data); };
        proc.ErrorDataReceived += (_, e) => { if (e.Data != null) sb.AppendLine(e.Data); };

        proc.Start();
        proc.BeginOutputReadLine();
        proc.BeginErrorReadLine();

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(timeoutMs);
        try
        {
            await proc.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            try { if (!proc.HasExited) proc.Kill(entireProcessTree: true); } catch { }
            throw new TimeoutException($"dust {arguments} превысил таймаут {timeoutMs} мс");
        }

        return (proc.ExitCode, StripAnsi(sb.ToString()));
    }

    /// <summary>Проверяет статус аутентификации через `dust status`.</summary>
    public async Task<AuthStatus> GetStatusAsync(CancellationToken ct = default)
    {
        var (_, output) = await RunDustAsync("status", timeoutMs: 30000, ct).ConfigureAwait(false);

        if (!output.Contains("Authenticated", StringComparison.OrdinalIgnoreCase)
            || output.Contains("Not authenticated", StringComparison.OrdinalIgnoreCase))
        {
            return AuthStatus.NotAuthenticated;
        }

        // User: Jane Doe (jane.doe@example.com)
        var userMatch = Regex.Match(output, @"User:\s*(.+?)\s*(?:\(([^)]+)\))?\s*$",
            RegexOptions.Multiline);
        // Workspace: my-workspace (role: admin)
        var wsMatch = Regex.Match(output, @"Workspace:\s*([^\(\r\n]+?)\s*(?:\(role:\s*([^)]+)\))?\s*$",
            RegexOptions.Multiline);

        string? user = userMatch.Success ? userMatch.Groups[1].Value.Trim() : null;
        string? email = userMatch.Success && userMatch.Groups[2].Success
            ? userMatch.Groups[2].Value.Trim() : null;
        string? ws = wsMatch.Success ? wsMatch.Groups[1].Value.Trim() : null;
        string? role = wsMatch.Success && wsMatch.Groups[2].Success
            ? wsMatch.Groups[2].Value.Trim() : null;

        return new AuthStatus(true, user, email, ws, role);
    }

    /// <summary>
    /// Запускает `dust login --force` в ВИДИМОМ окне терминала.
    /// Это обязательно: dust login интерактивный — после браузера нужно
    /// выбрать workspace стрелками в терминале. Без реального окна этот шаг
    /// не отрабатывает и workspace_sid остаётся пустым.
    /// GUI ждёт, пока пользователь закроет/завершит окно, затем перечитывает статус.
    /// </summary>
    public async Task<int> LoginInteractiveAsync(CancellationToken ct = default)
    {
        if (!File.Exists(Paths.DustCmd))
            throw new FileNotFoundException($"Не найден dust CLI: {Paths.DustCmd}");

        // cmd /k оставляет окно открытым после завершения, но мы хотим автозакрытие
        // при успехе. Используем /c и держим окно через паузу только если ошибка.
        // Команда: dust login --force, затем сообщение и пауза на 2 сек для чтения.
        string inner =
            $"\"{Paths.DustCmd}\" login --force & " +
            "echo. & echo ====================================== & " +
            "echo  Окно закроется автоматически. & " +
            "timeout /t 3 >nul";

        var psi = new ProcessStartInfo
        {
            FileName = "cmd.exe",
            Arguments = $"/c \"{inner}\"",
            WorkingDirectory = Paths.GatewayRoot,
            UseShellExecute = true,            // нужен настоящий терминал
            CreateNoWindow = false,            // окно ДОЛЖНО быть видимым
            WindowStyle = ProcessWindowStyle.Normal,
        };

        var proc = Process.Start(psi)
                   ?? throw new InvalidOperationException("Не удалось открыть окно терминала для входа.");

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(600000); // до 10 минут на вход + выбор workspace
        try
        {
            await proc.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            try { if (!proc.HasExited) proc.Kill(entireProcessTree: true); } catch { }
            throw new TimeoutException("Вход превысил таймаут. Окно терминала закрыто.");
        }

        return proc.ExitCode;
    }

    /// <summary>Запускает `dust logout`, чистит keychain (без окна).</summary>
    public Task<(int Code, string Output)> LogoutAsync(CancellationToken ct = default)
        => RunDustAsync("logout", timeoutMs: 30000, ct);
}
