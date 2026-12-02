param(
  [switch]$OpenBrowser
)

$ErrorActionPreference = 'Stop'
$port = if ($env:CLIPPER_PORT) { [int]$env:CLIPPER_PORT } else { 4173 }

function Resolve-NodePath {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe')
  )
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }
  throw 'Node.js was not found. Install Node.js or add node.exe to PATH.'
}

function Test-ClipperListening([int]$TargetPort) {
  $tcpClient = [System.Net.Sockets.TcpClient]::new()
  try {
    $connect = $tcpClient.BeginConnect('127.0.0.1', $TargetPort, $null, $null)
    return ($connect.AsyncWaitHandle.WaitOne(300) -and $tcpClient.Connected)
  } catch {
    return $false
  } finally {
    $tcpClient.Dispose()
  }
}

if (-not (Test-ClipperListening $port)) {
  $nodePath = Resolve-NodePath
  $nodeDir = Split-Path -Parent $nodePath
  $cfDir = Join-Path $env:LOCALAPPDATA 'Programs\cloudflared'
  $ytDir = Join-Path $env:LOCALAPPDATA 'Programs\yt-dlp'
  $extraPaths = @($nodeDir, $cfDir, $ytDir) | Where-Object { $_ -and (Test-Path $_) }
  if ($extraPaths.Count -gt 0) {
    $env:PATH = (($extraPaths -join ';') + ';' + $env:PATH)
  }
  Start-Process -FilePath $nodePath -ArgumentList 'server.js' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden
  for ($i = 0; $i -lt 30; $i++) {
    if (Test-ClipperListening $port) { break }
    Start-Sleep -Milliseconds 200
  }
}

if ($OpenBrowser) {
  Start-Process "http://127.0.0.1:$port"
}
