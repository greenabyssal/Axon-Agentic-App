@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js is not installed. Please install Node.js 22+ from https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [AgentApp] Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

if not exist "apps\web\dist\index.html" (
  echo [AgentApp] Building application...
  call npm run build
  if errorlevel 1 (
    echo [ERROR] Build failed.
    pause
    exit /b 1
  )
) else (
  if not exist "apps\server\dist\index.js" (
    echo [AgentApp] Building server...
    call npm run build
    if errorlevel 1 (
      echo [ERROR] Build failed.
      pause
      exit /b 1
    )
  )
)

echo [AgentApp] Launching on http://127.0.0.1:3456 ...
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:3456"
call npm start
pause
