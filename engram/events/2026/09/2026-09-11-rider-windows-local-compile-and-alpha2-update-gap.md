# The Windows shell compiles on the operator's PC from WSL, and alpha.2 installs cannot update themselves

Sidekick session, 2026-09-11, while building the setup wizard and the Windows update notice.

## Compiling the Windows shell without CI

The WinUI 3 shell (`sidekick/windows/Sidekick`) can be compiled on the operator's Windows PC
from WSL, which cuts a CI round trip (about ten minutes) out of every C# change:

- `dotnet.exe build` fails: `MrtCore.PriGen.targets` wants
  `Microsoft.Build.Packaging.Pri.Tasks.dll` from a Visual Studio AppxPackage folder that the bare
  .NET SDK does not have (MSB4062).
- Visual Studio's own MSBuild works:
  `"/mnt/c/Program Files/Microsoft Visual Studio/18/Community/MSBuild/Current/Bin/MSBuild.exe"`.
- Build from a copy on the Windows disk (rsync `windows/` and `VERSION` to
  `C:\Users\operator\AppData\Local\Temp\sidekick-build`), not over `\\wsl$`.
- The native core is not needed for a compile check: pass `-p:SkipRustBuild=true` and point
  `-p:SidekickCoreDll=` and `-p:SidekickDriverExe=` at any existing file. The copy steps run after the
  compile, so C# and XAML errors surface either way.

Full command: `MSBuild.exe Sidekick/Sidekick.csproj -restore -p:Configuration=Debug
-p:Platform=x64 -p:SkipRustBuild=true -p:SidekickCoreDll=<file> -p:SidekickDriverExe=<file> -v:m`.

Do not launch the result on that PC: the operator's installed Sidekick is usually running, and
the single-instance key hands a second launch to it.

## Installed Windows copies up to v0.2.0-alpha.2 never check the feed

Until commit af247c8 (2026-09-11) the Windows shell called only `SidekickUpdateStartup()`: it answered
Velopack's install hooks and never constructed `SidekickUpdater`, so an installed copy stayed the
version it was installed as. Anyone on alpha.2 or earlier has to install the next release by hand
once; from that release on, the tray icon's dot and the "Update to <version>..." item carry updates.

Mac copies of alpha.2 do check, but with the old behaviour: the update panel opens unasked. The
first release after 37df8c2 is the first where the Mac says an update only with the menu bar badge.

## Trap in the local compile: stale outputs survive the rsync

Found by a lane on 2026-09-11: the rsync into `sidekick-build` excludes `bin/` and `obj/`, and rsync's
`--delete` protects excluded paths on the receiver, so the previous run's build outputs stay. rsync
also restores each source file's original mtime, which can be older than those outputs, so MSBuild
declares the project up to date and runs the stale assembly (three unrelated test failures looked
like a regression). Wipe `bin` and `obj` in the destination before the rsync, or rsync without
excluding them.
