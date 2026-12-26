@echo off
setlocal DisableDelayedExpansion
if not defined USTC_ORCA_NODE exit /b 2
if not defined USTC_ORCA_STATE exit /b 2
set "NODE_OPTIONS="
set "NODE_PATH="
set "ELECTRON_RUN_AS_NODE="
"%USTC_ORCA_NODE%" --expose-internals "%~dp0..\launch.mjs" %*
exit /b %errorlevel%
