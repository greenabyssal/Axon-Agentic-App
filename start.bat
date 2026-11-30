@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js is not installed. Please install Node.js 22+ from https://nodejs.org/
  pause
  exit /b 1
)

rem Rebuild whenever the checked-out commit differs from the one the last build was made from,
rem so switching branches or pulling never leaves Axon running an old build.
set "REV="
for /f %%i in ('git rev-parse HEAD 2^>nul') do set "REV=%%i"
set "BUILT_REV="
if exist "apps\server\dist\.build-rev" set /p BUILT_REV=<"apps\server\dist\.build-rev"

set "NEED_INSTALL=0"
set "NEED_BUILD=0"
if not exist "node_modules" set "NEED_INSTALL=1"
if not exist "apps\web\dist\index.html" set "NEED_BUILD=1"
if not exist "apps\server\dist\index.js" set "NEED_BUILD=1"
if defined REV if not "%REV%"=="%BUILT_REV%" (
  set "NEED_INSTALL=1"
  set "NEED_BUILD=1"
)

if "%NEED_INSTALL%"=="1" (
  echo [Axon] Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

if "%NEED_BUILD%"=="1" (
  echo [Axon] Building application...
  call npm run build
  if errorlevel 1 (
    echo [ERROR] Build failed.
    pause
    exit /b 1
  )
  if defined REV >"apps\server\dist\.build-rev" echo %REV%
)

echo [Axon] Launching on http://127.0.0.1:3456 ...
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:3456"
call npm start
pause
