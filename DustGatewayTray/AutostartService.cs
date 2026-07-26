using System.IO;
using Microsoft.Win32;

namespace DustGatewayTray;

/// <summary>
/// Управляет автозапуском приложения через ключ реестра
/// HKCU\Software\Microsoft\Windows\CurrentVersion\Run.
/// </summary>
internal static class AutostartService
{
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string ValueName = "DustGatewayTray";

    private static string ExecutablePath =>
        Environment.ProcessPath ?? Path.Combine(AppContext.BaseDirectory, "DustGatewayTray.exe");

    /// <summary>Включён ли автозапуск (значение в реестре указывает на текущий exe).</summary>
    public static bool IsEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey, writable: false);
        var value = key?.GetValue(ValueName) as string;
        if (string.IsNullOrEmpty(value)) return false;
        // Сравниваем без учёта кавычек/регистра
        var stored = value.Trim('"');
        return string.Equals(stored, ExecutablePath, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>Включает автозапуск, прописывая путь к exe (с флагом --tray).</summary>
    public static void Enable()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey, writable: true)
                        ?? Registry.CurrentUser.CreateSubKey(RunKey);
        key.SetValue(ValueName, $"\"{ExecutablePath}\" --tray");
    }

    /// <summary>Отключает автозапуск.</summary>
    public static void Disable()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey, writable: true);
        if (key?.GetValue(ValueName) != null)
            key.DeleteValue(ValueName, throwOnMissingValue: false);
    }

    public static void Set(bool enabled)
    {
        if (enabled) Enable();
        else Disable();
    }
}
