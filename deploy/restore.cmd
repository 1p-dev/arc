@powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" -ArcAction restore %* & call exit /b %%ERRORLEVEL%%
