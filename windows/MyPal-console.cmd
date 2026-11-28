@echo off
chcp 65001 >nul
rem MyPal с журналом: окно консоли показывает, что делает бот. Закрой окно — бот остановится.
title MyPal
set "DIR=%~dp0"
set "DATA_DIR=%APPDATA%\MyPal"
if not exist "%DATA_DIR%" mkdir "%DATA_DIR%"
cd /d "%DIR%app"
start "" cmd /c "timeout /t 4 >nul & start http://localhost:3000"
"%DIR%node\node.exe" --no-warnings=ExperimentalWarning src\index.js
pause
