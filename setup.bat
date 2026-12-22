@echo off
REM ============================================================
REM  NEXUS Voice Chat - portable setup
REM  - creates a Python venv and installs edge-tts
REM  - installs the Node dependencies (always the latest SDK; re-run to update)
REM  - creates config.json with defaults (editable later)
REM  Run this once, then use run.bat
REM ============================================================
cd /d "%~dp0"

echo.
echo [1/5] Checking Python...
where python >nul 2>nul
if errorlevel 1 (
  echo   ERROR: Python not found. Install Python 3.10+ and retry.
  pause
  exit /b 1
)

if exist venv\Scripts\python.exe (
  echo   venv already present, skipping creation.
) else (
  echo   Creating virtual environment...
  python -m venv venv
  if errorlevel 1 (
    echo   ERROR: venv creation failed.
    pause
    exit /b 1
  )
)

echo [2/5] Installing TTS engines in the venv...
call venv\Scripts\activate.bat
pip install --quiet --disable-pip-version-check edge-tts
if errorlevel 1 (
  echo   ERROR: pip install edge-tts failed - check network.
  pause
  exit /b 1
)
REM Local offline engine (titl / teacher-in-the-loop): opt-in via the settings toggle.
REM Its Requires-Python marker says <3.13 but it runs fine on 3.13, so bypass it.
REM Failure here is non-fatal: edge-tts (the default) keeps working without it.
pip install --quiet --disable-pip-version-check teacher-in-the-loop==0.1.0 --ignore-requires-python
if errorlevel 1 (
  echo   WARNING: titl install failed - the local voice option is unavailable, edge-tts still works.
) else (
  REM English voice (af_heart) needs spaCy's en_core_web_sm; Italian uses eSpeak NG.
  python -m spacy download en_core_web_sm >nul 2>nul
)

echo [3/5] Checking Node.js...
where node >nul 2>nul
if errorlevel 1 (
  echo   ERROR: Node.js not found. Install Node 18+ and retry.
  pause
  exit /b 1
)

echo [4/5] Installing dependencies via npm...
if exist package.json goto :npm_install
echo   package.json missing - creating a default one...
> package.json (
  echo {
  echo   "name": "nexus",
  echo   "private": true,
  echo   "type": "module",
  echo   "description": "Portable local voice chat: web UI streaming answers from a local LLM with low-latency streaming voice - cloud edge-tts or fully local",
  echo   "dependencies": {
  echo     "@earendil-works/pi-coding-agent": "^1.8.0",
  echo     "typebox": "^1.3.27",
  echo     "unpdf": "^3.1.0"
  echo   }
  echo }
)
:npm_install
call npm install @earendil-works/pi-coding-agent@latest unpdf --no-audit --no-fund
if errorlevel 1 (
  echo   ERROR: npm install failed - check network.
  pause
  exit /b 1
)
REM show what got installed (handy after an update)
for /f "usebackq tokens=*" %%v in (`node -p "require('./node_modules/@earendil-works/pi-coding-agent/package.json').version" 2^>nul`) do echo   SDK: %%v

echo [5/5] Configuration (config.json)...
if exist config.json (
  echo   config.json already present - keeping it. Edit it to change settings.
  goto :finish
)
echo   Creating config.json - press Enter to accept the [default].
set /p CFG_PORT=  Chat port [8765]:
if "%CFG_PORT%"=="" set CFG_PORT=8765
set /p CFG_URL=  LLM baseUrl [http://127.0.0.1:9931/v1]:
if "%CFG_URL%"=="" set CFG_URL=http://127.0.0.1:9931/v1
set /p CFG_KEY=  API key [local]:
if "%CFG_KEY%"=="" set CFG_KEY=local

set /p CFG_HOST=  Public host for artifact links, optional [empty = localhost:port]:
set /p CFG_BIND=  Bind address, 0.0.0.0 for LAN [127.0.0.1]:
if "%CFG_BIND%"=="" set CFG_BIND=127.0.0.1
> config.json (
  echo {
  echo   "port": %CFG_PORT%,
  echo   "host": "%CFG_BIND%",
  echo   "publicHost": "%CFG_HOST%",
  echo   "historyMessages": 24,
  echo   "llm": {
  echo     "baseUrl": "%CFG_URL%",
  echo     "apiKey": "%CFG_KEY%"
  echo   },
  echo   "tts": {
  echo     "voicePrefixes": ["it-", "en-GB", "en-US"]
  echo   },
  echo   "pi": {
  echo     "cwd": "",
  echo     "resume": true,
  echo     "tools": false
  echo   },
  echo   "share": {
  echo     "enabled": false,
  echo     "defaultTtlH": 168,
  echo     "maxTtlH": 720
  echo   },
  echo   "exa": {
  echo     "apiKey": ""
  echo   }
  echo }
)
echo   config.json created - edit it anytime to change settings.
echo   NOTE: pi.tools stays false (safety): the agent file tools
echo   (write/edit/bash/...) are enabled ONLY by editing config.json manually.
echo   NOTE: exa.apiKey is empty by default - fill it in config.json to
echo   use your own Exa plan (without it, searches run on the anonymous tier).

:finish
echo.
echo   Setup complete. Then run:  run.bat
echo.
pause