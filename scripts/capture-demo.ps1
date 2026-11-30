#requires -Version 7.0
[CmdletBinding()]
param([string]$BrowserPath = (Join-Path ([Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) 'Microsoft/Edge/Application/msedge.exe'))
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $BrowserPath)) { throw 'Provide -BrowserPath pointing to a Chromium-based browser executable.' }
$root = Split-Path $PSScriptRoot
$images = Join-Path $root 'docs/images'
New-Item -ItemType Directory -Force -Path $images | Out-Null
foreach ($theme in @('light', 'dark')) {
    $page = Join-Path $root ".preview/dashboard-$theme.html"
    if (-not (Test-Path -LiteralPath $page)) { throw 'Run npm run build and npm run demo first.' }
    $profile = Join-Path ([IO.Path]::GetTempPath()) ('agy-synthetic-preview-' + [guid]::NewGuid().ToString('N'))
    $output = Join-Path $images "dashboard-$theme.png"
    $browserArgs = @('--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
        '--window-size=1280,850', '--force-device-scale-factor=1', '--virtual-time-budget=2000',
        ('--user-data-dir="' + $profile + '"'), ('--screenshot="' + $output + '"'), ([uri]$page).AbsoluteUri)
    $process = Start-Process -FilePath $BrowserPath -ArgumentList $browserArgs -WindowStyle Hidden -Wait -PassThru
    if ($process.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $output)) { throw "Failed to capture $theme demo." }
    Write-Output "Captured synthetic $theme preview."
}
