# Watchdog script to auto-restart Dust CLI Gateway if it crashes or stops
$ErrorActionPreference = "Stop"
$port = 8792
$hostAddr = "127.0.0.1"
$root = $PSScriptRoot
$checkInterval = 5

function IsGatewayUp() {
    try {
        $r = Invoke-WebRequest -Uri "http://${hostAddr}:${port}/health" -UseBasicParsing -TimeoutSec 2
        return $r.StatusCode -eq 200
    } catch { return $false }
}
function StartGateway() {
    $env:DUST_GATEWAY_HOST = $hostAddr
    $env:DUST_GATEWAY_PORT = "$port"
    # Optional: point the gateway at a specific working directory for its
    # OpenCode tool-calling context. Defaults to the gateway's own folder.
    $env:DUST_GATEWAY_WORKDIR = $root
    Start-Process node -ArgumentList server.mjs -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput "$root\out.log" -RedirectStandardError "$root\err.log"
    Start-Sleep -Seconds 3
}
while ($true) {
    if (-not (IsGatewayUp)) { StartGateway }
    Start-Sleep -Seconds $checkInterval
}
