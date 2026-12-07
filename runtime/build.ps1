# Build the OpenBot agent runtime image locally (Windows PowerShell or PowerShell 7).
# Usage: .\runtime\build.ps1 [-Image openbot/agent-runtime:latest] [-ClaudeCodeVersion latest] [extra docker build args]
[CmdletBinding()]
param(
  [string]$Image = $(if ($env:IMAGE) { $env:IMAGE } else { "openbot/agent-runtime:latest" }),
  [string]$ClaudeCodeVersion = "",
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$DockerArgs = @()
)
$ErrorActionPreference = "Stop"

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Write-Error "Docker is not installed. Install Docker Desktop, then run this again."
  exit 1
}
docker info *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Error "Docker is installed but not running. Start Docker Desktop and try again."
  exit 1
}

$argsList = @("build", "-t", $Image)
if ($ClaudeCodeVersion) { $argsList += @("--build-arg", "CLAUDE_CODE_VERSION=$ClaudeCodeVersion") }
if ($DockerArgs) { $argsList += $DockerArgs }
$argsList += $PSScriptRoot

Write-Host "Building $Image from $PSScriptRoot"
& docker @argsList
if ($LASTEXITCODE -ne 0) {
  Write-Error "docker build failed with exit code $LASTEXITCODE. See the output above."
  exit $LASTEXITCODE
}
Write-Host "Built $Image"
