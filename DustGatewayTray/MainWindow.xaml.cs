using System.Windows;
using System.Windows.Threading;
using Brush = System.Windows.Media.Brush;
using SolidColorBrush = System.Windows.Media.SolidColorBrush;
using Color = System.Windows.Media.Color;

namespace DustGatewayTray;

public partial class MainWindow : Window
{
    private readonly DustAuthService _auth = new();
    private readonly GatewayService _gateway = new();
    private readonly DispatcherTimer _statusTimer;
    private bool _busy;

    private static readonly Brush Green = new SolidColorBrush(Color.FromRgb(0xA6, 0xE3, 0xA1));
    private static readonly Brush Red = new SolidColorBrush(Color.FromRgb(0xF3, 0x8B, 0xA8));
    private static readonly Brush Grey = new SolidColorBrush(Color.FromRgb(0x6C, 0x70, 0x86));
    private static readonly Brush Yellow = new SolidColorBrush(Color.FromRgb(0xF9, 0xE2, 0xAF));

    public MainWindow()
    {
        InitializeComponent();
        PortText.Text = $"127.0.0.1:{Paths.Port}";
        AutostartCheck.IsChecked = AutostartService.IsEnabled();

        _statusTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(5) };
        _statusTimer.Tick += async (_, _) => await RefreshStatusAsync();

        Loaded += async (_, _) =>
        {
            await RefreshStatusAsync();
            _statusTimer.Start();
        };
    }

    private void Log(string message)
    {
        Dispatcher.Invoke(() =>
        {
            var ts = DateTime.Now.ToString("HH:mm:ss");
            LogText.Text += $"[{ts}] {message}\n";
            LogScroll.ScrollToEnd();
        });
    }

    private void SetBusy(bool busy)
    {
        _busy = busy;
        LoginButton.IsEnabled = !busy;
        LogoutButton.IsEnabled = !busy;
        RestartButton.IsEnabled = !busy;
    }

    private async Task RefreshStatusAsync()
    {
        if (_busy) return;
        try
        {
            var authTask = _auth.GetStatusAsync();
            var healthTask = _gateway.IsHealthyAsync();
            await Task.WhenAll(authTask, healthTask);

            var auth = authTask.Result;
            AuthDot.Fill = auth.Authenticated ? Green : Red;
            AuthText.Text = auth.Describe();
            LoginButton.IsEnabled = !_busy;
            LogoutButton.IsEnabled = !_busy && auth.Authenticated;

            bool healthy = healthTask.Result;
            GatewayDot.Fill = healthy ? Green : Red;
            GatewayText.Text = healthy ? "Gateway работает" : "Gateway остановлен";
        }
        catch (Exception ex)
        {
            Log($"Ошибка статуса: {ex.Message}");
        }
    }

    private async void OnLoginClick(object sender, RoutedEventArgs e)
    {
        SetBusy(true);
        AuthDot.Fill = Yellow;
        AuthText.Text = "Открыто окно входа...";
        Log("Открываю окно терминала для входа.");
        Log("1) Пройди вход в браузере.  2) ВЫБЕРИ workspace стрелками в окне терминала.");
        try
        {
            int code = await _auth.LoginInteractiveAsync();
            Log(code == 0 ? "Окно входа закрыто." : $"Окно входа закрыто (код {code}).");

            // Проверяем РЕАЛЬНЫЙ статус, а не код выхода окна:
            // важно, что workspace выбран.
            var status = await _auth.GetStatusAsync();
            if (status.Authenticated && !string.IsNullOrEmpty(status.Workspace))
            {
                Log($"Вход подтверждён: {status.User} ({status.Workspace}). Перезапускаю gateway...");
                await _gateway.RestartAsync();
                Log("Gateway перезапущен.");
            }
            else
            {
                Log("Вход не завершён: не выбран workspace. Нажми «Войти» ещё раз и выбери workspace в терминале.");
            }
        }
        catch (Exception ex)
        {
            Log($"Ошибка входа: {ex.Message}");
        }
        finally
        {
            SetBusy(false);
            await RefreshStatusAsync();
        }
    }

    private async void OnLogoutClick(object sender, RoutedEventArgs e)
    {
        SetBusy(true);
        Log("Запуск dust logout...");
        try
        {
            var (code, output) = await _auth.LogoutAsync();
            Log(output.Trim());
            Log(code == 0 ? "Выход выполнен." : $"Выход завершился с кодом {code}.");
        }
        catch (Exception ex)
        {
            Log($"Ошибка выхода: {ex.Message}");
        }
        finally
        {
            SetBusy(false);
            await RefreshStatusAsync();
        }
    }

    private async void OnRestartClick(object sender, RoutedEventArgs e)
    {
        SetBusy(true);
        GatewayDot.Fill = Yellow;
        GatewayText.Text = "Перезапуск...";
        Log("Перезапуск gateway...");
        try
        {
            bool ok = await _gateway.RestartAsync();
            Log(ok ? "Gateway перезапущен." : "Не удалось перезапустить gateway. Смотри логи.");
        }
        catch (Exception ex)
        {
            Log($"Ошибка перезапуска: {ex.Message}");
        }
        finally
        {
            SetBusy(false);
            await RefreshStatusAsync();
        }
    }

    private void OnAutostartToggle(object sender, RoutedEventArgs e)
    {
        try
        {
            bool enabled = AutostartCheck.IsChecked == true;
            AutostartService.Set(enabled);
            Log(enabled ? "Автозапуск включён." : "Автозапуск отключён.");
        }
        catch (Exception ex)
        {
            Log($"Ошибка автозапуска: {ex.Message}");
            AutostartCheck.IsChecked = AutostartService.IsEnabled();
        }
    }
}
