# PorterAI Harness · Windows uninstaller
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1 -Prefix "D:\Tools\PorterAI" -Force

[CmdletBinding()]
param(
  [string]$Prefix = "",
  [switch]$Force,
  [switch]$KeepSessions
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($Prefix)) {
  $Prefix = Join-Path $env:LOCALAPPDATA "PorterAI"
}
$Prefix = [System.IO.Path]::GetFullPath($Prefix)

Write-Host ""
Write-Host "PorterAI Harness - uninstaller" -ForegroundColor White
Write-Host "  Prefix: $Prefix" -ForegroundColor Gray
Write-Host ""

if (-not (Test-Path $Prefix)) {
  Write-Host "Nothing to remove (prefix does not exist)." -ForegroundColor Yellow
  exit 0
}

if (-not $Force) {
  $answer = Read-Host "Remove the CLI at $Prefix? [y/N]"
  if ($answer -notmatch "^(y|yes)$") {
    Write-Host "Cancelled." -ForegroundColor Yellow
    exit 0
  }
}

$userPath = [System.Environment]::GetEnvironmentVariable("Path", "User")
if ($null -ne $userPath -and $userPath -ne "") {
  $entries = $userPath.Split(";") | Where-Object { $_ -ne "" -and $_.TrimEnd("\") -ine $Prefix.TrimEnd("\") }
  $newPath = $entries -join ";"
  [System.Environment]::SetEnvironmentVariable("Path", $newPath, "User")
  Write-Host "  Removed from user PATH" -ForegroundColor Green
}

Remove-Item -Path $Prefix -Recurse -Force
Write-Host "  Removed $Prefix" -ForegroundColor Green

if (-not $KeepSessions) {
  Write-Host ""
  Write-Host "Session data lives inside each project under .porterai\\ and was NOT touched." -ForegroundColor Gray
  Write-Host "Remove it per project with:  Remove-Item -Recurse -Force .porterai" -ForegroundColor Gray
}

Write-Host ""
Write-Host "Done." -ForegroundColor Green
Write-Host ""
