using System.Diagnostics;
using System.IO;

namespace DustGatewayTray;

/// <summary>
/// Централизованные пути и константы для управления Dust CLI Gateway.
/// </summary>
internal static class Paths
{
    /// <summary>Корневая папка gateway (где лежит server.mjs).</summary>
    public static string GatewayRoot { get; } =
        Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            ".config", "opencode", "dust-cli-gateway");

    public static string ServerScript => Path.Combine(GatewayRoot, "server.mjs");

    public static string OutLog => Path.Combine(GatewayRoot, "dust-cli-gateway.out.log");

    public static string ErrLog => Path.Combine(GatewayRoot, "dust-cli-gateway.err.log");

    /// <summary>Локальный бинарь dust CLI внутри node_modules.</summary>
    public static string DustCmd => Path.Combine(GatewayRoot, "node_modules", ".bin", "dust.cmd");

    /// <summary>Полный путь к node.exe, если найден.</summary>
    public static readonly string? NodeExe = FindNodeExecutable();

    /// <summary>Хост и порт, на которых слушает gateway.</summary>
    public const string Host = "127.0.0.1";
    public const int Port = 8792;

    public static string HealthUrl => $"http://{Host}:{Port}/health";

    /// <summary>Рабочая директория, передаётся gateway через DUST_GATEWAY_WORKDIR.</summary>
    public static string WorkDir { get; set; } =
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    /// <summary>Имя процесса node (для поиска/останова).</summary>
    public const string NodeProcessName = "node";

    /// <summary>
    /// Пытается найти исполняемый файл node.exe по нескольким стандартным путям и PATH.
    /// </summary>
    private static string? FindNodeExecutable()
    {
        string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        string roaming = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

        string[] candidates =
        [
            @"C:\Program Files\nodejs\node.exe",
            @"C:\Program Files (x86)\nodejs\node.exe",
            Path.Combine(roaming, "nvm", "node.exe"),
            Path.Combine(localAppData, "nvm", "node.exe"),
            @"C:\ProgramData\nvm\node.exe",
        ];

        foreach (var c in candidates)
        {
            if (File.Exists(c))
                return c;
        }

        // Fallback: пытаемся найти через where.exe или в PATH
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = "where.exe",
                Arguments = "node.exe",
                UseShellExecute = false,
                RedirectStandardOutput = true,
                CreateNoWindow = true,
            };
            using var proc = Process.Start(psi);
            if (proc != null)
            {
                string output = proc.StandardOutput.ReadToEnd();
                proc.WaitForExit(5000);
                var first = output.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault();
                if (!string.IsNullOrWhiteSpace(first) && File.Exists(first.Trim()))
                    return first.Trim();
            }
        }
        catch { }

        return null;
    }
}
