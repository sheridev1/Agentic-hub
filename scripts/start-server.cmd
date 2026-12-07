@echo off
rem Runs Agent Hub and restarts it if it stops. Started at login by the "Agent Hub server" shortcut
rem that `npm run autostart` puts in the Windows Startup folder. Close this window to stop Agent Hub.
title Agent Hub server
cd /d "%~dp0.."
for /f %%p in ('node -p "require('./config.json').port"') do set PORT=%%p

:loop
netstat -ano | findstr /r /c:"127\.0\.0\.1:%PORT% .*LISTENING" >nul
if not errorlevel 1 (
  echo Agent Hub is already running on port %PORT%.
  timeout /t 5 /nobreak >nul
  exit /b 0
)
call npm start
echo.
echo Agent Hub stopped. Restarting in 10 seconds; close this window to keep it stopped.
timeout /t 10 /nobreak >nul
goto loop
