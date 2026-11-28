@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo ERROR: Node.js is required. Install the current LTS release from https://nodejs.org/
    pause
    exit /b 1
)

node -e "const [major, minor] = process.versions.node.split('.').map(Number); if (major < 22 || (major === 22 && minor < 13)) { console.error('ERROR: Node.js 22.13 or newer is required.'); process.exitCode = 1; }"
if errorlevel 1 (
    pause
    exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
    echo ERROR: npm was not found. Reinstall Node.js with npm included.
    pause
    exit /b 1
)

if not exist ".env" (
    if not exist ".env.example" (
        echo ERROR: Neither .env nor .env.example was found.
        echo Restore .env.example or create a .env file with the required settings.
        pause
        exit /b 1
    )
    copy /Y ".env.example" ".env" >nul
    if errorlevel 1 (
        echo ERROR: Could not create .env from .env.example.
        pause
        exit /b 1
    )
    echo Created .env from .env.example.
    echo.
)

if not exist "node_modules\express\package.json" goto installDependencies
if not exist "node_modules\@sendgrid\mail\package.json" goto installDependencies
goto startApp

:installDependencies
    echo Installing project dependencies...
    call npm install
    if errorlevel 1 (
        echo ERROR: Dependency installation failed. Check your internet connection and try again.
        pause
        exit /b 1
    )

:startApp
echo Starting NOIR Date Planner...
echo Main app:     http://localhost:3000
echo Admin portal: http://localhost:3001/admin
echo Press Ctrl+C in this window to stop the server.
echo.
set "NODE_ENV=development"
set "OPEN_BROWSER=1"
node --env-file=.env server.js
if errorlevel 1 (
    echo.
    echo NOIR stopped with an error. Check the server output and database file settings.
    pause
    exit /b 1
)
