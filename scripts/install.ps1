# PorterAI Harness · Windows installer
#
# Usage (no admin required):
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
#
# Options:
#   -Source <path-or-npm-spec>   Local checkout (default) or npm package name
#   -Prefix <dir>                Install prefix (default: %LOCALAPPDATA%\PorterAI)
#   -InstallNode                 Try to install Node.js LTS via winget if missing
#   -NoPath                      Do not modify the user PATH
#   -Force                       Reinstall over an existing installation
#
# The script installs the CLI into a private prefix and adds it to the *user* PATH,
# so no administrator rights are needed.

[CmdletBinding()]
param(
  [string]$Source = "",
  [string]$Prefix = "",
  [switch]$InstallNode,
  [switch]$NoPath,
  [switch]$Force
)

$ErrorActionPreference = "Stop"

function Step($message) { Write-Host "==> $message" -ForegroundColor Cyan }
function Ok($message) { Write-Host "  OK  $message" -ForegroundColor Green }
function Fail($message) { Write-Host "  !!  $message" -ForegroundColor Red }

Write-Host ""
Write-Host "PorterAI Harness - installer" -ForegroundColor White
Write-Host ""

# --- 1. Node.js ---------------------------------------------------------------
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $nodeCommand) {
  if ($InstallNode) {
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($null -eq $winget) {
      Fail "Node.js is missing and winget is unavailable. Install Node.js 22 LTS from https://nodejs.org/ and re-run."
      exit 1
    }
    Step "Installing Node.js LTS via winget..."
    & winget install --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0) {
      Fail "winget failed. Install Node.js manually from https://nodejs.org/."
      exit 1
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
    $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
  }

  if ($null -eq $nodeCommand) {
    Fail "Node.js 20.11+ is required (22 LTS recommended)."
    Write-Host "  Download: https://nodejs.org/en/download" -ForegroundColor Gray
    Write-Host "  Or re-run with -InstallNode to let winget install it." -ForegroundColor Gray
    exit 1
  }
}

$nodeVersion = (& node --version).Trim().TrimStart("v")
$parts = $nodeVersion.Split(".")
$major = [int]$parts[0]
$minor = [int]$parts[1]
if ($major -lt 20 -or ($major -eq 20 -and $minor -lt 11)) {
  Fail "Node.js $nodeVersion is too old; 20.11+ is required (22 LTS recommended)."
  exit 1
}
Ok "Node.js v$nodeVersion"

# --- 2. Install prefix --------------------------------------------------------
if ([string]::IsNullOrWhiteSpace($Prefix)) {
  $Prefix = Join-Path $env:LOCALAPPDATA "PorterAI"
}
$Prefix = [System.IO.Path]::GetFullPath($Prefix)
New-Item -ItemType Directory -Force -Path $Prefix | Out-Null
Ok "Install prefix: $Prefix"

# --- 3. Resolve source --------------------------------------------------------
if ([string]::IsNullOrWhiteSpace($Source)) {
  $checkout = Split-Path $PSScriptRoot -Parent
  if (Test-Path (Join-Path $checkout "package.json")) {
    $Source = $checkout
  } else {
    $Source = "porterai-harness@latest"
  }
}
Step "Installing from: $Source"

# A git checkout does not contain dist/ (it is gitignored): build it first.
if (Test-Path (Join-Path $Source "package.json")) {
  $distEntry = Join-Path $Source "dist\cli\main.js"
  if (-not (Test-Path $distEntry)) {
    Step "Local checkout has no dist/ - installing dev dependencies and building..."
    Push-Location $Source
    try {
      & npm install --no-audit --no-fund
      if ($LASTEXITCODE -ne 0) { throw "npm install failed in $Source" }
      & npm run build
      if ($LASTEXITCODE -ne 0) { throw "npm run build failed in $Source" }
    } finally {
      Pop-Location
    }
  }
}

$npmArgs = @("install", "--global", "--prefix", $Prefix, "--no-audit", "--no-fund")
if ($Force) { $npmArgs += "--force" }
& npm @npmArgs $Source
if ($LASTEXITCODE -ne 0) {
  Fail "npm install failed (exit $LASTEXITCODE)."
  exit 1
}

$cli = Join-Path $Prefix "porterai.cmd"
if (-not (Test-Path $cli)) {
  Fail "Install finished but $cli was not created."
  exit 1
}
Ok "CLI installed: $cli"

# --- 4. User PATH -------------------------------------------------------------
if (-not $NoPath) {
  $userPath = [System.Environment]::GetEnvironmentVariable("Path", "User")
  if ($null -eq $userPath) { $userPath = "" }
  $entries = $userPath.Split(";") | Where-Object { $_ -ne "" }
  $already = $entries | Where-Object { $_.TrimEnd("\") -ieq $Prefix.TrimEnd("\") }
  if ($null -eq $already) {
    $newPath = if ($userPath.Trim() -eq "") { $Prefix } else { $userPath.TrimEnd(";") + ";" + $Prefix }
    [System.Environment]::SetEnvironmentVariable("Path", $newPath, "User")
    Ok "Added to user PATH (open a new terminal to pick it up)"
  } else {
    Ok "Already on user PATH"
  }
} else {
  Write-Host "  (skipped PATH update; call $cli directly)" -ForegroundColor Gray
}

# --- 5. Verify ----------------------------------------------------------------
Step "Verifying installation..."
$version = & $cli --version
if ($LASTEXITCODE -ne 0) {
  Fail "Verification failed. Try: $cli doctor"
  exit 1
}
Ok "PorterAI Harness v$version"

Write-Host ""
Write-Host "Next steps:" -ForegroundColor White
Write-Host "  1. cd into a project" -ForegroundColor Gray
Write-Host "  2. porterai init" -ForegroundColor Gray
Write-Host "  3. set DEEPSEEK_API_KEY (or run: porterai auth set)" -ForegroundColor Gray
Write-Host "  4. porterai doctor" -ForegroundColor Gray
Write-Host "  5. porterai run `"summarize this repository`"" -ForegroundColor Gray
Write-Host "  6. porterai serve    # Web UI at http://127.0.0.1:5678" -ForegroundColor Gray
Write-Host ""
Write-Host "No API key? Try the offline tour: porterai demo" -ForegroundColor Cyan
Write-Host ""
