# Runs when you open the laptop (sign-in, unlock, wake from sleep): makes sure Agent Hub and cswap auto are
# running, then tells the Brain you are here. On the first open of a new day that starts your day.
# Installed by `npm run autostart` as the "Agent Hub" scheduled task; removed by `npm run autostart:off`.
$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
$port = (Get-Content (Join-Path $root 'config.json') -Raw | ConvertFrom-Json).port
function Test-Listening { [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }

if (-not (Test-Listening)) {
  Start-Process -FilePath $env:ComSpec -ArgumentList '/c', "`"$PSScriptRoot\start-server.cmd`"" -WorkingDirectory $root -WindowStyle Minimized
}
$cswap = (Get-Command cswap -ErrorAction SilentlyContinue) -or (Test-Path "$env:USERPROFILE\.local\bin\cswap.exe")
if ($cswap -and -not (Get-Process cswap -ErrorAction SilentlyContinue)) {
  Start-Process -FilePath $env:ComSpec -ArgumentList '/c', "`"$PSScriptRoot\start-cswap.cmd`"" -WorkingDirectory $root -WindowStyle Minimized
}

foreach ($i in 1..60) { if (Test-Listening) { break }; Start-Sleep -Seconds 2 }
$keyFile = Join-Path $root 'data\brain\presence.key'
foreach ($i in 1..15) { if (Test-Path $keyFile) { break }; Start-Sleep -Seconds 2 }
Start-Sleep -Seconds 20 # after a wake the network needs a moment before the readers can fetch anything
$key = (Get-Content $keyFile -Raw).Trim()
foreach ($i in 1..3) {
  try {
    Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/presence" -Headers @{ 'x-presence-key' = $key } -ContentType 'application/json' -Body '{}' | Out-Null
    break
  } catch { Start-Sleep -Seconds 10 }
}
