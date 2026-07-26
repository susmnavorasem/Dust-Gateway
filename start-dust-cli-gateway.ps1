param(
  [string]$WorkDir = ".",
  [int]$Port = 8792
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Node = "node"
$OutLogFile = Join-Path $Root "dust-cli-gateway.out.log"
$ErrLogFile = Join-Path $Root "dust-cli-gateway.err.log"

$existing = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($existing) {
  "Dust CLI Gateway already listening on 127.0.0.1:$Port"
  exit 0
}

$env:DUST_GATEWAY_HOST = "127.0.0.1"
$env:DUST_GATEWAY_PORT = "$Port"
$env:DUST_GATEWAY_WORKDIR = $WorkDir

Start-Process -FilePath $Node `
  -ArgumentList @("server.mjs") `
  -WorkingDirectory $Root `
  -WindowStyle Hidden `
  -RedirectStandardOutput $OutLogFile `
  -RedirectStandardError $ErrLogFile

Start-Sleep -Seconds 3

$started = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if (!$started) {
  throw "Dust CLI Gateway did not start. Check logs: $OutLogFile and $ErrLogFile"
}

"Dust CLI Gateway started on 127.0.0.1:$Port for workdir $WorkDir"
