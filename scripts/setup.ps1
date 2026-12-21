<#
.SYNOPSIS
  Installs codex-helper-mcp and registers it with Claude Code (Windows / PowerShell 7+ or Windows PowerShell 5.1).
.EXAMPLE
  ./scripts/setup.ps1
  ./scripts/setup.ps1 -Scope user -Name codex-agent -Force
  ./scripts/setup.ps1 -Doctor
  ./scripts/setup.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [ValidateSet('user', 'local', 'project')] [string] $Scope = 'user',
  [ValidatePattern('^[A-Za-z0-9_-]+$')] [string] $Name = 'codex-agent',
  [string[]] $Env = @(),
  [switch] $SkipBuild,
  [switch] $Force,
  [switch] $Doctor,
  [switch] $Uninstall
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Entry = Join-Path $Root 'dist/index.js'

function Test-Tool([string] $tool, [string] $hint) {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "Missing required tool: $tool ($hint)" }
}
function Test-Version([string] $text, [int] $major, [int] $minor) {
  if ($text -notmatch '(\d+)\.(\d+)') { return $false }
  $a = [int]$Matches[1]; $b = [int]$Matches[2]
  return ($a -gt $major) -or ($a -eq $major -and $b -ge $minor)
}
# Windows PowerShell 5.1 turns native stderr output into a terminating error under $ErrorActionPreference = 'Stop'
# when it is redirected (2>&1, *> $null). Run native probes with 'Continue' and judge only by exit code / stdout.
function Invoke-Probe([string] $exe, [string[]] $arguments) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & $exe @arguments 2>&1 | ForEach-Object { "$_" }
    $code = $LASTEXITCODE
  } finally { $ErrorActionPreference = $prev }
  return @{ ExitCode = $code; Output = @($out) }
}
function Invoke-Checked([string] $exe, [string[]] $arguments) {
  & $exe @arguments
  if ($LASTEXITCODE -ne 0) { throw "$exe $($arguments -join ' ') failed with exit code $LASTEXITCODE" }
}

if ($Uninstall) {
  if (Get-Command claude -ErrorAction SilentlyContinue) {
    if ((Invoke-Probe 'claude' @('mcp', 'get', $Name)).ExitCode -eq 0) { Invoke-Checked 'claude' @('mcp', 'remove', $Name, '--scope', $Scope) }
    else { Write-Host "No MCP server named '$Name' is registered." }
  }
  Write-Host 'Local data (~/.codex-helper-mcp) was kept. Delete it manually if you no longer need task history.'
  return
}

Test-Tool node 'install Node.js 22.13 or newer'
Test-Tool npm 'it ships with Node.js'
Test-Tool git 'install Git 2.38 or newer'
if (-not (Test-Version (& node -v) 22 13)) { throw "Node $(& node -v) is too old; need >= 22.13." }
if (-not (Test-Version (& git --version) 2 38)) { throw "$(& git --version) is too old; need >= 2.38." }

if (-not $SkipBuild -and -not $Doctor) {
  Push-Location $Root
  try {
    Invoke-Checked 'npm' @('install', '--no-audit', '--no-fund')
    Invoke-Checked 'npm' @('run', 'build')
  } finally { Pop-Location }
}
if (-not (Test-Path $Entry)) { throw "Build output not found at $Entry. Run without -SkipBuild." }

$codexJs = Join-Path $Root 'node_modules/@openai/codex/bin/codex.js'
if (Test-Path $codexJs) {
  Write-Host "Codex CLI: $(& node $codexJs --version)"
  $login = (Invoke-Probe 'node' @($codexJs, 'login', 'status')).Output | Select-Object -First 1
  if ("$login" -match 'Not logged in' -or -not "$login") { Write-Warning 'Codex is not logged in. Run: codex login (ChatGPT account)' }
  else { Write-Host "Codex login: $login" }
} elseif (Get-Command codex -ErrorAction SilentlyContinue) {
  Write-Host "Codex CLI: $(& codex --version)"
} else { Write-Warning 'Codex CLI not found.' }

if ($Doctor) { Write-Host "Build present: $Entry"; return }

if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
  Write-Host 'Claude Code CLI was not found, so nothing was registered. Once installed, run:'
  Write-Host "  claude mcp add --transport stdio --scope $Scope $Name -- node `"$Entry`""
  exit 1
}
if ((Invoke-Probe 'claude' @('mcp', 'get', $Name)).ExitCode -eq 0) {
  if (-not $Force) { throw "An MCP server named '$Name' already exists. Re-run with -Force to replace it." }
  Invoke-Checked 'claude' @('mcp', 'remove', $Name, '--scope', $Scope)
}
# --env swallows the next token as another KEY=VALUE, so --transport must sit between it and the name.
$args = @('mcp', 'add', '--scope', $Scope)
foreach ($e in $Env) { $args += @('--env', $e) }
$args += @('--transport', 'stdio', $Name, '--', 'node', $Entry)
Invoke-Checked 'claude' $args
Write-Host "Registered '$Name'. Next: codex login, then run /mcp in Claude Code."
