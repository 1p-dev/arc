@powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" -ArcAction upgrade %* & call exit /b %%ERRORLEVEL%%
