# Installs Peel on Windows:
#   irm https://raw.githubusercontent.com/JR-4B3/Peel/main/install.ps1 | iex
# For the nightly channel, set $env:PEEL_CHANNEL = 'nightly' first.
# Everything runs inside one script block, so a download cut off part way fails to parse and runs nothing.
# It downloads Peel's Windows binary from the newest release on the channel, checks it against the
# release's checksum, and runs that release's own installer (peel.exe --install-release). Peel has
# Bun built in. Releases from before that hold only the source; for those it installs Bun first and
# runs src/update.ts install.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  # Windows PowerShell 5.1 can default to TLS versions GitHub refuses.
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $repository = if ($env:PEEL_REPOSITORY) { $env:PEEL_REPOSITORY } else { 'JR-4B3/Peel' }
  $channel = if ($env:PEEL_CHANNEL -eq 'nightly') { 'nightly' } else { 'stable' }

  # The stable release is the newest v<version> release that is not a prerelease. GitHub's
  # "latest" release was the playback engine's for a while.
  $api = "https://api.github.com/repos/$repository/releases"
  # GitHub allows 60 anonymous API calls an hour per address. CI shares addresses, so it passes its token.
  $headers = @{ Accept = 'application/vnd.github+json' }
  if ($env:GITHUB_TOKEN) { $headers.Authorization = "Bearer $env:GITHUB_TOKEN" }
  $release = if ($channel -eq 'nightly') { Invoke-RestMethod "$api/tags/nightly" -Headers $headers }
    # The parentheses make PowerShell 7 pass on each release instead of the whole list as one.
    else { (Invoke-RestMethod "$api`?per_page=30" -Headers $headers) | Where-Object { -not $_.draft -and -not $_.prerelease -and $_.tag_name -match '^v\d' } | Select-Object -First 1 }
  # Windows on Arm runs the x64 binary.
  $binaryName = 'peel-windows-x64.tar.gz'
  $binaryUrl = ($release.assets | Where-Object name -eq $binaryName).browser_download_url
  $name = if ($binaryUrl) { $binaryName } else { 'peel.tar.gz' }
  $archiveUrl = ($release.assets | Where-Object name -eq $name).browser_download_url
  $sumsUrl = ($release.assets | Where-Object name -eq 'SHASUMS256.txt').browser_download_url
  if (-not $archiveUrl -or -not $sumsUrl) { throw "There is no $channel release of Peel to install." }

  $work = Join-Path ([IO.Path]::GetTempPath()) ("peel-install-" + [guid]::NewGuid())
  New-Item -ItemType Directory -Path (Join-Path $work 'peel') | Out-Null
  try {
    $archive = Join-Path $work $name
    Invoke-WebRequest $archiveUrl -OutFile $archive -UseBasicParsing
    $sums = Join-Path $work 'SHASUMS256.txt'
    Invoke-WebRequest $sumsUrl -OutFile $sums -UseBasicParsing
    $expected = (Get-Content $sums | Where-Object { $_ -match ('\s' + [regex]::Escape($name) + '\s*$') } | Select-Object -First 1) -replace '\s.*$', ''
    if (-not $expected -or (Get-FileHash $archive -Algorithm SHA256).Hash -ne $expected.ToUpper()) { throw 'The download did not match its published checksum.' }
    # The system's tar, named in full: Git's tar, often first on PATH, reads C: as a host.
    & (Join-Path $env:SystemRoot 'System32\tar.exe') -xzf $archive -C (Join-Path $work 'peel')
    if ($LASTEXITCODE) { throw 'Could not unpack Peel.' }
    if ($binaryUrl) {
      # Peel writes its launcher with powershell, named in full by releases that have the binary.
      & (Join-Path $work 'peel\peel.exe') --install-release --channel $channel --archive $archive --sums $sums
      if ($LASTEXITCODE) { throw 'Peel did not install.' }
    } else {
      $bunCommand = Get-Command bun -ErrorAction SilentlyContinue
      # Bun's installer puts bun.exe in $env:BUN_INSTALL\bin when that is set, else in ~\.bun\bin.
      $bunHome = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } else { Join-Path $env:USERPROFILE '.bun' }
      # A relative BUN_INSTALL is resolved against PowerShell's current folder, as Bun's installer does.
      $bun = if ($bunCommand) { $bunCommand.Source } else { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath((Join-Path $bunHome 'bin\bun.exe')) }
      if (-not (Test-Path $bun)) {
        Write-Host 'Peel runs on Bun. Installing Bun from bun.sh first.'
        Invoke-RestMethod https://bun.sh/install.ps1 | Invoke-Expression
        if (-not (Test-Path $bun)) { throw "Bun's installer did not leave bun.exe in $(Split-Path $bun)." }
      }

      # Releases up to 0.1.1 start powershell by name to write the launcher, and the launcher script
      # looks for bun on PATH.
      $env:Path = "$env:SystemRoot\System32\WindowsPowerShell\v1.0;$(Split-Path $bun);$env:Path"
      # Releases from before --archive ignore it and download the newest release again.
      & $bun (Join-Path $work 'peel\src\update.ts') install --channel $channel --archive $archive --sums $sums
      if ($LASTEXITCODE) { throw 'Peel did not install.' }
    }
  } finally { Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue }

  $launcher = Join-Path $env:LOCALAPPDATA 'Peel\bin\peel.cmd'
  # Nobody answers in CI, in a scheduled task or under -NonInteractive, where Read-Host fails.
  $unattended = $env:CI -or -not [Environment]::UserInteractive -or ([Environment]::GetCommandLineArgs() -match '^-noni')
  $answer = if ($unattended) { 'n' } else { Read-Host 'Sign in to Apple Music now? This downloads the player, about 110 MB. [Y/n]' }
  if ($answer -match '^[Nn]') { Write-Host 'Open a new terminal and run peel --connect when you are ready, then peel.' }
  else {
    & $launcher --connect
    if (-not $LASTEXITCODE) { Write-Host 'Open Peel from the Start menu, or run peel in a new terminal.' }
  }
}
