@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js not found. Install it: winget install OpenJS.NodeJS.LTS & pause & exit /b)
if not exist node_modules call npm install
node server.js
pause
