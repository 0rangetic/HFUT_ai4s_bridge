@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js not found in PATH. Please install Node.js 18+ LTS. & pause & exit /b 1)
echo ============================================
echo  合工大AI4S API转发桥启动中...
echo  本地管理控制台: http://127.0.0.1:18434
echo  转发监听端口:   http://127.0.0.1:18433
echo ============================================
node bridge.mjs
pause
