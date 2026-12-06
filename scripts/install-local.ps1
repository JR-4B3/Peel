# Installs a peel command and a Start menu entry for this checkout on Windows.
# Run it with: powershell -ExecutionPolicy Bypass -File scripts\install-local.ps1
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot

$bunCommand = Get-Command bun -ErrorAction SilentlyContinue
$bun = $null
if ($bunCommand) { $bun = $bunCommand.Source }
elseif (Test-Path "$env:USERPROFILE\.bun\bin\bun.exe") { $bun = "$env:USERPROFILE\.bun\bin\bun.exe" }

# A release holds the compiled peel.exe, with Bun built in. A source folder runs on Bun.
if (-not (Test-Path (Join-Path $project 'peel.exe'))) {
  if (-not $bun) { Write-Host 'Install Bun before installing Peel from a source folder.'; exit 1 }
  Push-Location $project
  try {
    & $bun install --frozen-lockfile
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
  } finally { Pop-Location }
}

# A release install (bun src/update.ts install) sets PEEL_RELEASE_ROOT. Its launcher starts whichever
# version current names, so updates need no new launcher. The icon is copied there, because old
# versions are removed after an update.
$releaseRoot = $env:PEEL_RELEASE_ROOT
$assets = Join-Path $project 'assets'
if ($releaseRoot) {
  $assets = Join-Path $releaseRoot 'assets'
  New-Item -ItemType Directory -Force -Path $assets | Out-Null
  Copy-Item (Join-Path $project 'assets\peel.*') $assets -Force
}

$bin = Join-Path $env:LOCALAPPDATA 'Peel\bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$launcher = Join-Path $bin 'peel.cmd'
if ((Test-Path $launcher) -and -not (Select-String -Path $launcher -Pattern '^rem Peel launcher' -Quiet)) {
  Write-Host "An existing $launcher belongs to another program. Leaving it in place."
  exit 1
}
# The Start menu entry is checked before anything changes, so a conflict leaves the old launcher.
$description = 'Search your Apple Music library and control playback'
$shortcutPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'Peel.lnk'
$shell = New-Object -ComObject WScript.Shell
if ((Test-Path $shortcutPath) -and $shell.CreateShortcut($shortcutPath).Description -ne $description) {
  Write-Host "An existing $shortcutPath belongs to another program. Leaving it in place."
  exit 1
}
# chcp switches cmd to UTF-8 before it reads the paths, so folders with any name work.
# Batch files treat % as a variable marker, so a literal % is doubled.
if ($releaseRoot) {
  $root = $releaseRoot.Replace('%', '%%')
  $start = @(
    'set "PEEL_VERSION="',
    ('set /p PEEL_VERSION=<"{0}\current"' -f $root),
    'if not defined PEEL_VERSION exit /b 1',
    ('set "PEEL_DIR={0}\versions\%PEEL_VERSION%"' -f $root),
    # Every version shares one engine download.
    ('set "PEEL_ELECTRON_DIR={0}\electron"' -f $root)
  )
} else {
  $start = @(('set "PEEL_DIR={0}"' -f $project.Replace('%', '%%')))
}
# A source folder, or a version from before Peel was compiled, runs on Bun. The launcher looks for
# it each time, since Bun may come after the launcher: first where it was at install, then on PATH
# and in its default folder.
$installedBun = if ($bun) { $bun.Replace('%', '%%') } else { '' }
$run = @(
  ('set "PEEL_BUN={0}"' -f $installedBun),
  'if not exist "%PEEL_BUN%" for %%b in (bun.exe) do set "PEEL_BUN=%%~$PATH:b"',
  'if not defined PEEL_BUN set "PEEL_BUN=%USERPROFILE%\.bun\bin\bun.exe"',
  'if not exist "%PEEL_BUN%" (echo This version of Peel runs on Bun, which is not installed. Install it from https://bun.sh. & exit /b 1)',
  '"%PEEL_BUN%" src\index.ts %*',
  'exit /b'
)
# "Peel launcher 2" tells src/update.ts that this launcher starts compiled versions.
# cmd reads a batch file a line at a time from where it left off. An update rewrites this file while
# Peel runs from it, and once Peel exits, cmd reads on at the old file's length in the new one. The
# line of spaces is longer than any launcher, so that position falls inside it, and the line after
# it ends the old run. A new run jumps over both.
$skip = @('@echo off', 'rem Peel launcher 2', 'goto start', (' ' * 4096), 'exit /b', ':start')
$lines = $skip + @('setlocal', 'chcp 65001 >nul') + $start + @('cd /d "%PEEL_DIR%" 2>nul || (echo Peel is missing from "%PEEL_DIR%". Run the Peel installer again. & exit /b 1)', 'if exist "%PEEL_DIR%\peel.exe" goto peel') + $run + @(':peel', '"%PEEL_DIR%\peel.exe" %*', 'exit /b')
# Written beside the old launcher and moved over it once the Start menu entry is saved, so a failed
# step leaves the old one working.
$newLauncher = "$launcher.$PID.tmp"
[System.IO.File]::WriteAllText($newLauncher, ($lines -join "`r`n") + "`r`n", (New-Object System.Text.UTF8Encoding $false))

# New terminals find peel once its folder is on the user's PATH.
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not (($userPath -split ';') -contains $bin)) {
  $newPath = if ($userPath) { "$userPath;$bin" } else { $bin }
  [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
}

# Windows Terminal shows Peel's colours and Unicode symbols. The older console host is the fallback.
$shortcut = $shell.CreateShortcut($shortcutPath)
$terminal = Get-Command wt.exe -ErrorAction SilentlyContinue
if ($terminal) {
  $shortcut.TargetPath = $terminal.Source
  $shortcut.Arguments = ('--title Peel "{0}"' -f $launcher)
} else {
  $shortcut.TargetPath = $launcher
  $shortcut.Arguments = ''
}
$shortcut.WorkingDirectory = if ($releaseRoot) { $releaseRoot } else { $project }
$shortcut.Description = $description
$shortcut.IconLocation = Join-Path $assets 'peel.ico'
$shortcut.Save()
Move-Item -Force $newLauncher $launcher

Write-Host "Installed $launcher and the Peel Start menu entry. Open a new terminal, run peel --connect once, then peel."
