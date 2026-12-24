@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul || (
  echo [ERROR] Node.js not found in PATH.
  echo Please install Node.js 18+ LTS from https://nodejs.org/ and retry.
  pause
  exit /b 1
)

node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)" >nul 2>nul || (
  echo [ERROR] Node.js 18+ is required. Current version:
  node -v
  echo Please upgrade from https://nodejs.org/ and retry.
  pause
  exit /b 1
)

if not exist ".env" (
  if exist ".env.example" (
    copy /Y ".env.example" ".env" >nul
    echo [INIT] Created .env from .env.example.
  )
)

echo ============================================
echo  HFUT AI4S API Bridge starting...
echo  Bridge Endpoint : http://127.0.0.1:18433
echo  Admin Console   : http://127.0.0.1:18434
echo  Open the Admin Login URL printed below
echo  (or use configured ADMIN_TOKEN) to sign in.
echo ============================================
node bridge.mjs
pause
