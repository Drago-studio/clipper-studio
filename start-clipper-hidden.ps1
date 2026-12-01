$ErrorActionPreference = 'Stop'
$nodePath = (Get-Command node -ErrorAction Stop).Source
$tcpClient = [System.Net.Sockets.TcpClient]::new()
try {
  $connect = $tcpClient.BeginConnect('127.0.0.1', 4173, $null, $null)
  if ($connect.AsyncWaitHandle.WaitOne(300) -and $tcpClient.Connected) { exit 0 }
} catch {
} finally {
  $tcpClient.Dispose()
}

Start-Process -FilePath $nodePath -ArgumentList 'server.js' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden
