#requires -Version 5.1
<#
.SYNOPSIS
Builds the Command Code Desktop Windows installer.

.DESCRIPTION
Compiles installer\command-code-desktop.iss with Inno Setup's command-line
compiler (ISCC.exe) and writes dist\CommandCodeDesktop-Setup-<Version>.exe.

Requirements:
  - Inno Setup 6.3 or newer, e.g.
      winget install --id JRSoftware.InnoSetup -e --scope user
      choco install innosetup -y
  - A release build of the app at target\release\command-code-desktop.exe
    (cargo build --release).

The script can be run from the repository root or from the installer directory:
everything is resolved relative to this script. It exits non-zero on any
failure.

.PARAMETER Version
Setup version, e.g. 0.0.1. Passed to ISCC as /DMyAppVersion=<Version> and used
for the output file name. Defaults to 0.0.1. Must be numeric (x.y, x.y.z or
x.y.z.w) because the same value is written to the Setup.exe VersionInfo fields.

.PARAMETER IsccPath
Optional explicit path to ISCC.exe. When omitted, PATH, the standard Inno Setup
install directories, and target\inno are searched.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File installer\build.ps1

.EXAMPLE
powershell -ExecutionPolicy Bypass -File installer\build.ps1 -Version 0.1.0
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$Version = "0.0.1",

    [Parameter(Position = 1)]
    [Alias("Iscc")]
    [string]$IsccPath = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Keep console output UTF-8 so ISCC messages are readable on any code page.
try {
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
}
catch {
    # Some hosts do not allow changing the console encoding; not fatal.
}

function Stop-WithError {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host ("ERROR: {0}" -f $Message) -ForegroundColor Red
    exit 1
}

function Find-Iscc {
    param([string]$Explicit = "")

    if (-not [string]::IsNullOrWhiteSpace($Explicit)) {
        if (-not (Test-Path -LiteralPath $Explicit -PathType Leaf)) {
            Stop-WithError ("ISCC.exe not found at -IsccPath '{0}'." -f $Explicit)
        }
        return (Resolve-Path -LiteralPath $Explicit).Path
    }

    $candidates = New-Object System.Collections.Generic.List[string]

    # 1. ISCC on PATH.
    $command = Get-Command -Name "ISCC.exe" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $command) {
        $candidates.Add([string]$command.Source)
    }

    # 2. Standard install folders, including per-user installs (winget
    #    --scope user puts it under LocalAppData\Programs) and a local
    #    target\inno fallback.
    $roots = New-Object System.Collections.Generic.List[string]
    $rootCandidates = @(
        ${env:ProgramFiles(x86)},
        $env:ProgramFiles,
        (Join-Path $env:LOCALAPPDATA "Programs")
    )
    foreach ($root in $rootCandidates) {
        if (-not [string]::IsNullOrWhiteSpace($root) -and (Test-Path -LiteralPath $root -PathType Container)) {
            $roots.Add($root)
        }
    }
    foreach ($root in $roots) {
        $candidates.Add((Join-Path $root "Inno Setup 6\ISCC.exe"))
        $candidates.Add((Join-Path $root "Inno Setup 7\ISCC.exe"))
        Get-ChildItem -LiteralPath $root -Directory -Filter "Inno Setup*" -ErrorAction SilentlyContinue |
            Sort-Object -Property Name -Descending |
            ForEach-Object { $candidates.Add((Join-Path $_.FullName "ISCC.exe")) }
    }
    $candidates.Add((Join-Path $repoRoot "target\inno\ISCC.exe"))
    $candidates.Add((Join-Path $repoRoot "target\InnoSetup\ISCC.exe"))
    $candidates.Add((Join-Path $repoRoot "tools\Inno Setup 6\ISCC.exe"))

    foreach ($candidate in ($candidates | Select-Object -Unique)) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }

    Stop-WithError @"
ISCC.exe was not found. Install Inno Setup 6.3 or newer first, for example:
  winget install --id JRSoftware.InnoSetup -e --scope user --silent --accept-package-agreements --accept-source-agreements
  choco install innosetup -y
or pass the compiler path explicitly:
  .\installer\build.ps1 -IsccPath "C:\Path\To\ISCC.exe"
"@
}

# ---------------------------------------------------------------------------
# Resolve and validate inputs. All paths come from the script location, so the
# build works from the repo root or from installer\.
# ---------------------------------------------------------------------------
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
$issFile = Join-Path $PSScriptRoot "command-code-desktop.iss"
$binary = Join-Path $repoRoot "target\release\command-code-desktop.exe"
$icon = Join-Path $repoRoot "assets\icon.ico"
$license = Join-Path $repoRoot "LICENSE"
$readme = Join-Path $repoRoot "README.md"
$distDir = Join-Path $repoRoot "dist"

$Version = $Version.Trim()
if ($Version -notmatch '^\d+(\.\d+){1,3}$') {
    Stop-WithError ("Version '{0}' is not valid. Use a numeric version such as 0.0.1 or 0.0.1.0." -f $Version)
}

$outputFile = Join-Path $distDir ("CommandCodeDesktop-Setup-{0}.exe" -f $Version)

if (-not (Test-Path -LiteralPath $issFile -PathType Leaf)) {
    Stop-WithError ("Installer script not found: {0}" -f $issFile)
}
if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) {
    Stop-WithError ("Release binary not found: {0}. Build it first with: cargo build --release" -f $binary)
}
foreach ($required in @($icon, $license, $readme)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        Stop-WithError ("Required file not found: {0}" -f $required)
    }
}

# Resolve ISCC after validating the inputs, so a missing app binary reports the
# real problem even on a machine where Inno Setup is not installed yet.
$iscc = Find-Iscc -Explicit $IsccPath

if (-not (Test-Path -LiteralPath $distDir -PathType Container)) {
    New-Item -ItemType Directory -Path $distDir -Force | Out-Null
}

# Remove a stale output first so a failed compile can never be mistaken for a
# successful build.
if (Test-Path -LiteralPath $outputFile -PathType Leaf) {
    Remove-Item -LiteralPath $outputFile -Force
}

Write-Host "Command Code Desktop - installer build"
Write-Host ("  ISCC:    {0}" -f $iscc)
Write-Host ("  Version: {0}" -f $Version)
Write-Host ("  Script:  {0}" -f $issFile)
Write-Host ("  Output:  {0}" -f $outputFile)
Write-Host ""

# Do not redirect stderr of ISCC: Windows PowerShell 5.1 turns redirected native
# stderr into ErrorRecords, and $ErrorActionPreference=Stop would abort there.
& $iscc ("/DMyAppVersion={0}" -f $Version) $issFile
$isccExit = $LASTEXITCODE

if ($isccExit -ne 0) {
    Stop-WithError ("ISCC failed with exit code {0}." -f $isccExit)
}
if (-not (Test-Path -LiteralPath $outputFile -PathType Leaf)) {
    Stop-WithError ("ISCC exited 0 but the expected installer was not created: {0}" -f $outputFile)
}

$built = Get-Item -LiteralPath $outputFile
Write-Host ""
Write-Host "Installer built successfully." -ForegroundColor Green
Write-Host ("  Path: {0}" -f $built.FullName)
Write-Host ("  Size: {0:N0} bytes ({1:N2} MB)" -f $built.Length, ($built.Length / 1MB))
exit 0
