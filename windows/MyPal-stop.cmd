@echo off
chcp 65001 >nul
rem Остановить MyPal (только наш node.exe из папки программы)
powershell -NoProfile -Command "$d=(Resolve-Path '%~dp0').Path; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like \"*$d*\" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
echo MyPal остановлен.
timeout /t 2 >nul
