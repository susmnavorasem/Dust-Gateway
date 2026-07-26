using System.Drawing;
using System.Windows;
using WinForms = System.Windows.Forms;
using Application = System.Windows.Application;

namespace DustGatewayTray;

public partial class App : Application
{
    private WinForms.NotifyIcon? _trayIcon;
    private MainWindow? _window;
    private readonly GatewayService _gateway = new();
    private bool _reallyExit;

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);

        // Не закрываем приложение при закрытии окна — живём в трее.
        ShutdownMode = ShutdownMode.OnExplicitShutdown;

        bool startedFromTray = e.Args.Any(a =>
            string.Equals(a, "--tray", StringComparison.OrdinalIgnoreCase));

        SetupTrayIcon();

        _window = new MainWindow();
        _window.Closing += OnWindowClosing;

        if (startedFromTray)
        {
            // Автозапуск: окно скрыто, поднимаем gateway в фоне.
            TryStartGatewayInBackground();
        }
        else
        {
            _window.Show();
        }
    }

    private async void TryStartGatewayInBackground()
    {
        try
        {
            if (!await _gateway.IsHealthyAsync())
            {
                await _gateway.StartAsync();
                ShowBalloon("Dust Gateway", "Gateway запущен в фоне.");
            }
        }
        catch (Exception ex)
        {
            ShowBalloon("Dust Gateway", $"Не удалось запустить gateway: {ex.Message}",
                WinForms.ToolTipIcon.Warning);
        }
    }

    private void SetupTrayIcon()
    {
        var menu = new WinForms.ContextMenuStrip();
        menu.Items.Add("Открыть", null, (_, _) => ShowWindow());
        menu.Items.Add(new WinForms.ToolStripSeparator());
        menu.Items.Add("Перезапустить Gateway", null, async (_, _) =>
        {
            try
            {
                await _gateway.RestartAsync();
                ShowBalloon("Dust Gateway", "Gateway перезапущен.");
            }
            catch (Exception ex)
            {
                ShowBalloon("Dust Gateway", $"Ошибка: {ex.Message}",
                    WinForms.ToolTipIcon.Error);
            }
        });
        menu.Items.Add(new WinForms.ToolStripSeparator());
        menu.Items.Add("Выход", null, (_, _) => ExitApp());

        _trayIcon = new WinForms.NotifyIcon
        {
            Icon = CreateTrayIcon(),
            Visible = true,
            Text = "Dust Gateway",
            ContextMenuStrip = menu,
        };
        _trayIcon.DoubleClick += (_, _) => ShowWindow();
    }

    /// <summary>Рисует простую иконку в рантайме (синий круг с буквой D).</summary>
    private static Icon CreateTrayIcon()
    {
        using var bmp = new Bitmap(32, 32);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);
            using var bg = new SolidBrush(Color.FromArgb(0x89, 0xB4, 0xFA));
            g.FillEllipse(bg, 1, 1, 30, 30);
            using var font = new Font("Segoe UI", 16, System.Drawing.FontStyle.Bold, GraphicsUnit.Pixel);
            using var fg = new SolidBrush(Color.FromArgb(0x1E, 0x1E, 0x2E));
            var sf = new StringFormat
            {
                Alignment = StringAlignment.Center,
                LineAlignment = StringAlignment.Center
            };
            g.DrawString("D", font, fg, new RectangleF(0, 0, 32, 32), sf);
        }
        IntPtr hIcon = bmp.GetHicon();
        // Клонируем в управляемую Icon, чтобы освободить хэндл.
        using var tmp = Icon.FromHandle(hIcon);
        var icon = (Icon)tmp.Clone();
        NativeMethods.DestroyIcon(hIcon);
        return icon;
    }

    private void ShowWindow()
    {
        if (_window is null) return;
        _window.Show();
        _window.WindowState = WindowState.Normal;
        _window.Activate();
        _window.Topmost = true;
        _window.Topmost = false;
    }

    private void OnWindowClosing(object? sender, System.ComponentModel.CancelEventArgs e)
    {
        if (_reallyExit) return;
        // Прячем в трей вместо закрытия.
        e.Cancel = true;
        _window?.Hide();
        ShowBalloon("Dust Gateway", "Свёрнуто в трей. Двойной клик — открыть.");
    }

    private void ShowBalloon(string title, string text,
        WinForms.ToolTipIcon icon = WinForms.ToolTipIcon.Info)
    {
        _trayIcon?.ShowBalloonTip(3000, title, text, icon);
    }

    private void ExitApp()
    {
        _reallyExit = true;
        if (_trayIcon is not null)
        {
            _trayIcon.Visible = false;
            _trayIcon.Dispose();
        }
        Shutdown();
    }
}

internal static class NativeMethods
{
    [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
    public static extern bool DestroyIcon(IntPtr handle);
}
