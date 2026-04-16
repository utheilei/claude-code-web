Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Repo root = ../ from this script's directory
$ROOT_DIR = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $ROOT_DIR

# Mirror bin/claude-haha behavior:
# - If CLAUDE_CODE_FORCE_RECOVERY_CLI=1, run local recovery CLI
# - Otherwise run full Ink TUI CLI
$forceRecovery = $env:CLAUDE_CODE_FORCE_RECOVERY_CLI
if ($forceRecovery -eq "1") {
  & bun --env-file=.env ./src/localRecoveryCli.ts @args
  exit $LASTEXITCODE
}

& bun --env-file=.env ./src/entrypoints/cli.tsx @args
exit $LASTEXITCODE

