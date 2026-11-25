@echo off
title BridgePlan to Model
chcp 65001 >nul

echo ============================================================
echo  BridgePlan to Model - Starte Anwendung...
echo ============================================================
echo.

set ROOT=%~dp0
set WEB_DIR=%ROOT%web
set DIST_INDEX=%ROOT%web\dist\index.html
set NODE_MODULES=%ROOT%web\node_modules

:: npm-Abhaengigkeiten installieren falls fehlend
if not exist "%NODE_MODULES%" (
    echo Installiere npm-Abhaengigkeiten...
    pushd "%WEB_DIR%"
    npm install
    popd
    if errorlevel 1 ( echo FEHLER: npm install. & pause & exit /b 1 )
    goto :build
)

:: Neubau erzwingen wenn --rebuild uebergeben oder dist fehlt
if /i "%1"=="--rebuild" goto :build
if not exist "%DIST_INDEX%" goto :build
goto :start

:build
echo Baue Frontend (npm run build)...
pushd "%WEB_DIR%"
npm run build
popd
if errorlevel 1 ( echo FEHLER: Build fehlgeschlagen. & pause & exit /b 1 )
echo.

:start
echo Starte Server auf http://localhost:8080
echo (Beenden: dieses Fenster schliessen oder Strg+C)
echo.
python "%ROOT%_serve.py"
pause
