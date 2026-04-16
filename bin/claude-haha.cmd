@echo off
setlocal

rem Repo root = ../ from this script's directory
set "ROOT_DIR=%~dp0.."
pushd "%ROOT_DIR%" >nul

rem Mirror bin/claude-haha behavior:
rem - If CLAUDE_CODE_FORCE_RECOVERY_CLI=1, run local recovery CLI
rem - Otherwise run full Ink TUI CLI
if "%CLAUDE_CODE_FORCE_RECOVERY_CLI%"=="1" (
  bun --env-file=.env ./src/localRecoveryCli.ts %*
  set "EXITCODE=%ERRORLEVEL%"
  popd >nul
  exit /b %EXITCODE%
)

bun --env-file=.env ./src/entrypoints/cli.tsx %*
set "EXITCODE=%ERRORLEVEL%"
popd >nul
exit /b %EXITCODE%

