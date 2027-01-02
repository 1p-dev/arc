@powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" -ArcAction smoke-check %* & call exit /b %%ERRORLEVEL%%
