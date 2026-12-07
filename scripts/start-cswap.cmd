@echo off
rem Runs `cswap auto`, which switches Claude Code to another of your accounts when the active one nears
rem its rate limit, so agent sessions keep working. Restarts it if it stops. Started at login by the
rem "Claude account switcher" shortcut that `npm run autostart` adds. Close this window to stop it.
title Claude account switcher (cswap auto)
set CSWAP=cswap
where cswap >nul 2>nul || set "CSWAP=%USERPROFILE%\.local\bin\cswap.exe"

:loop
tasklist /fi "imagename eq cswap.exe" | find /i "cswap.exe" >nul
if not errorlevel 1 (
  echo cswap is already running.
  timeout /t 5 /nobreak >nul
  exit /b 0
)
"%CSWAP%" auto
echo.
echo cswap auto stopped. Restarting in 30 seconds; close this window to keep it stopped.
timeout /t 30 /nobreak >nul
goto loop
