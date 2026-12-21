@echo off
REM ---------------------------------------------------------------------------
REM  ASCII-only wrapper. Do NOT add Chinese text to this file.
REM
REM  cmd.exe parses .cmd byte-by-byte using the active code page, and Chinese
REM  batch files broke in two different ways here:
REM    - UTF-8 + `chcp 65001`: some echo lines got executed as commands;
REM    - GBK: a trailing byte landed on a cmd metacharacter and split the line.
REM  All Chinese messages and the real logic live in tools\launch.ps1
REM  (UTF-8 with BOM), which PowerShell parses correctly.
REM ---------------------------------------------------------------------------
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\launch.ps1" %*
if errorlevel 1 pause
