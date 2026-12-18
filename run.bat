@echo off
REM Start the voice chat server (run setup.bat first if not done yet)
cd /d "%~dp0"

REM Port 8765 busy? (another chat instance left running) -> stop it, then start
set "OWNER="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr LISTENING ^| findstr ":8765 "') do if not defined OWNER set "OWNER=%%p"
if defined OWNER (
  echo Port 8765 is busy ^(PID %OWNER%^) - checking...
  tasklist /FI "PID eq %OWNER%" /NH | findstr /i "node.exe" >nul 2>&1
  if not errorlevel 1 (
    echo Stopping the other chat instance...
    taskkill /PID %OWNER% /T /F >nul 2>&1
    ping -n 2 127.0.0.1 >nul
  ) else (
    echo WARNING: port held by a non-node process ^(PID %OWNER%^) - it may fail.
  )
)

node server.mjs
pause