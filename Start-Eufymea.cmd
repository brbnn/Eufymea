@echo off
setlocal
cd /d "%~dp0" || exit /b 1
where node.exe >nul 2>nul || goto :no_node
node -e "const [major,minor]=process.versions.node.split('.').map(Number);if(major<22||(major===22&&minor<12))process.exit(1)" || goto :no_node
if /i not "%~1"=="--check" (
  node -e "const n=require('node:net'),s=n.connect(Number(process.env.PORT||4173),process.env.HOST||'127.0.0.1');s.setTimeout(2000);s.on('connect',()=>{console.error('Server port is already occupied. No installation or second server will be started.');s.destroy();process.exitCode=1});s.on('timeout',()=>{console.error('Could not check the server port.');s.destroy();process.exitCode=1});s.on('error',e=>{if(e.code!=='ECONNREFUSED'){console.error(e.code);process.exitCode=1}})"
  if errorlevel 1 goto :failed
)
call :check
if not errorlevel 1 goto :ready
if /i "%~1"=="--check" exit /b 1
echo Installing the dependencies from package-lock.json...
call npm.cmd ci --include=dev --no-audit --no-fund
if errorlevel 1 goto :failed
call :check
if errorlevel 1 goto :failed
:ready
if /i "%~1"=="--check" exit /b 0
echo Starting Eufymea. When the server prints its address, open it in your browser.
call npx.cmd --no-install tsx apps/backend/src/server.ts
if errorlevel 1 goto :failed
exit /b 0

:check
node -e "const r=require('node:module').createRequire(require('node:path').resolve('apps/backend/package.json'));const missing=['tsx','express','dotenv','eufy-security-client','ws','ffmpeg-static','hls.js'].filter(m=>{try{r.resolve(m);return false}catch{return true}});if(missing.length){console.error('Missing app dependencies: '+missing.join(', '));process.exit(1)}console.log('App dependencies found.')"
exit /b %errorlevel%
:no_node
echo Eufymea needs Node.js 22.12 or later and npm.
goto :failed
:failed
if /i not "%~1"=="--check" pause
exit /b 1
