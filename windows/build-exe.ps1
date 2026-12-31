<#
.SYNOPSIS
Builds windows\build\WingMCPTray.exe, the tray app that runs this checkout's server. Only needs Go.
.PARAMETER Install
Also copies it to %LOCALAPPDATA%\WingMCP, and starts it again there if it was running.
.PARAMETER RepoPath
The checkout the app runs. This one, unless given.
.PARAMETER Arch
amd64 or arm64. This machine's, unless given.
.EXAMPLE
powershell -ExecutionPolicy Bypass -File windows\build-exe.ps1 -Install
#>
param(
  [switch]$Install,
  [string]$RepoPath = (Split-Path -Parent $PSScriptRoot),
  [ValidateSet('amd64', 'arm64')]
  [string]$Arch = $(if ("$env:PROCESSOR_ARCHITECTURE$env:PROCESSOR_ARCHITEW6432" -match 'ARM64') { 'arm64' } else { 'amd64' })
)
$ErrorActionPreference = 'Stop'

if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
  throw 'go is not on PATH: install it from https://go.dev/dl/, or with "winget install GoLang.Go", and open a new terminal.'
}
if ($RepoPath -match "['`"]") {
  throw 'The path of the checkout holds a quote: pass -RepoPath with another one, and set repoPath in settings.json (see windows\README.md).'
}

$output = Join-Path $PSScriptRoot 'build\WingMCPTray.exe'
$fresh = Join-Path $PSScriptRoot 'build\WingMCPTray.new.exe'
$flags = "-H=windowsgui -s -w -X 'main.bakedRepo=$($RepoPath.Replace('\', '/'))'"
$saved = $env:GOOS, $env:GOARCH, $env:CGO_ENABLED
Push-Location $PSScriptRoot
try {
  $env:GOOS = $env:GOARCH = $null
  go run ./tools/resource -arch $Arch
  if ($LASTEXITCODE -ne 0) { throw 'The resources could not be made.' }
  $env:GOOS = 'windows'
  $env:GOARCH = $Arch
  $env:CGO_ENABLED = '0'
  go build -trimpath -ldflags $flags -o $fresh .
  if ($LASTEXITCODE -ne 0) { throw 'The build failed.' }
}
finally {
  Pop-Location
  $env:GOOS, $env:GOARCH, $env:CGO_ENABLED = $saved
}

# Windows does not replace a program that runs. Ending the app this way leaves the server running, and
# the new copy takes it back over through data\menubar.pid, so an update does not interrupt it.
$running = @(Get-Process -Name WingMCPTray -ErrorAction SilentlyContinue)
$runningPath = $running | Select-Object -First 1 -ExpandProperty Path
if ($running) {
  $running | Stop-Process -Force
  $running | Wait-Process -Timeout 10
}
Move-Item -Force $fresh $output
Write-Host "Built $output ($Arch)"

$start = $runningPath
if ($Install) {
  $folder = Join-Path $env:LOCALAPPDATA 'WingMCP'
  $installed = Join-Path $folder 'WingMCPTray.exe'
  New-Item -ItemType Directory -Force $folder | Out-Null
  Copy-Item -Force $output $installed
  Write-Host "Installed $installed"
  $start = $installed
}

if ($running) {
  Start-Process $start
}
else {
  if (-not $start) { $start = $output }
  Write-Host "Start it with: & '$start'"
}
