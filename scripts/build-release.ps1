# PorterAI Harness · build a release artifact (Windows PowerShell)
#
# Produces:
#   release/porterai-harness-<version>.tgz      (npm package)
#   release/SHA256SUMS.txt
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-release.ps1

[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
Push-Location $root
try {
  Write-Host "==> typecheck" -ForegroundColor Cyan
  & npm run typecheck
  if ($LASTEXITCODE -ne 0) { throw "typecheck failed" }

  Write-Host "==> test" -ForegroundColor Cyan
  & npm test
  if ($LASTEXITCODE -ne 0) { throw "tests failed" }

  Write-Host "==> pack" -ForegroundColor Cyan
  $release = Join-Path $root "release"
  New-Item -ItemType Directory -Force -Path $release | Out-Null
  & npm pack --pack-destination $release
  if ($LASTEXITCODE -ne 0) { throw "npm pack failed" }

  $tgz = Get-ChildItem $release -Filter "*.tgz" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($null -eq $tgz) { throw "no tgz produced" }
  $hash = (Get-FileHash $tgz.FullName -Algorithm SHA256).Hash.ToLower()
  "$hash  $($tgz.Name)" | Set-Content -Encoding ascii (Join-Path $release "SHA256SUMS.txt")
  Write-Host ""
  Write-Host "Release artifact:" -ForegroundColor Green
  Write-Host "  $($tgz.FullName)" -ForegroundColor Gray
  Write-Host "  sha256 $hash" -ForegroundColor Gray
  Write-Host ""
  Write-Host "Install on a machine with Node 20.11+:" -ForegroundColor White
  Write-Host "  npm install -g $($tgz.FullName)" -ForegroundColor Gray
  Write-Host "  porterai --version" -ForegroundColor Gray
} finally {
  Pop-Location
}
