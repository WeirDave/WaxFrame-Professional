@echo off
rem Start-WaxFrame.cmd
rem
rem Double-click to open WaxFrame. If a newer release is out it is installed
rem first; offline, or if the update cannot run, the installed version opens.
rem To pin it: right-click this file, then "Show more options", "Send to",
rem "Desktop (create shortcut)".
rem
rem This is only a launcher for Update-WaxFrame.ps1 -Start, which does the work.
rem It leaves this folder first and ends on the updater's own line for the same
rem reasons as Update-WaxFrame.cmd: the updater swaps this folder by renaming it.

setlocal
set "WF_UPDATER=%~dp0Update-WaxFrame.ps1"

if not exist "%WF_UPDATER%" (
  start "" "%~dp0index.html"
  exit /b 0
)

cd /d "%TEMP%"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%WF_UPDATER%" -Start & exit
