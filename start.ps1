#Requires -Version 5.1
<#
.SYNOPSIS
    Startet die BridgePlan-to-Model Webanwendung.
.PARAMETER Rebuild
    Erzwingt einen neuen Frontend-Build vor dem Start.
.PARAMETER Debug
    Aktiviert ausfuehrliche Log-Ausgabe.
#>
param(
    [switch]$Rebuild,
    [switch]$Debug
)

$ErrorActionPreference = 'Stop'
$Root    = $PSScriptRoot
$WebDir  = Join-Path $Root "web"
$Serve   = Join-Path $Root "_serve.py"

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  BridgePlan to Model" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

# ── Frontend bauen ────────────────────────────────────────────────────────────
$nodeModules = Join-Path $WebDir "node_modules"
$distIndex   = Join-Path $WebDir "dist\index.html"

if (-not (Test-Path $nodeModules)) {
    Write-Host "Installiere npm-Abhaengigkeiten..." -ForegroundColor Yellow
    Push-Location $WebDir; npm install; Pop-Location
    $Rebuild = $true
}

if ($Rebuild -or -not (Test-Path $distIndex)) {
    Write-Host "Baue Frontend (npm run build)..." -ForegroundColor Yellow
    Push-Location $WebDir; npm run build; Pop-Location
    if (-not (Test-Path $distIndex)) {
        Write-Host "FEHLER: Build fehlgeschlagen." -ForegroundColor Red
        Read-Host "Enter druecken"; exit 1
    }
    Write-Host "Build abgeschlossen." -ForegroundColor Green
    Write-Host ""
}

# ── Server starten ────────────────────────────────────────────────────────────
Write-Host "Starte Server auf http://localhost:8080 ..." -ForegroundColor Green
Write-Host "(Beenden: Strg+C)" -ForegroundColor Gray
Write-Host ""

$env:PYTHONIOENCODING = "utf-8"
python $Serve
