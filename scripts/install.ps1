param([switch]$WithCompare, [switch]$Token, [switch]$NoSkill)
$ErrorActionPreference = 'Stop'
$Src = Split-Path -Parent $PSScriptRoot
$Dest = if ($env:FIG_BRIDGE_HOME) { $env:FIG_BRIDGE_HOME } else { Join-Path $HOME '.fig-bridge' }
$Utf8 = New-Object System.Text.UTF8Encoding $false

function Invoke-Native([scriptblock]$Cmd, [switch]$Quiet) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { if ($Quiet) { & $Cmd *> $null } else { & $Cmd | Out-Host } } finally { $ErrorActionPreference = $prev }
  $LASTEXITCODE
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js 18+ is required: winget install OpenJS.NodeJS.LTS' }
if ([int](node -p "process.versions.node.split('.')[0]") -lt 18) { throw 'Node.js 18+ is required' }

$prevHomeCheck = $env:FIG_BRIDGE_HOME
$env:FIG_BRIDGE_HOME = $Dest
try {
  Invoke-Native { node (Join-Path $Src 'scripts\check-running.mjs') } | Out-Null
} finally {
  if ($null -eq $prevHomeCheck) { Remove-Item Env:FIG_BRIDGE_HOME -ErrorAction SilentlyContinue }
  else { $env:FIG_BRIDGE_HOME = $prevHomeCheck }
}

New-Item -ItemType Directory -Force -Path $Dest, (Join-Path $Dest 'tools') | Out-Null
$serverDest = Join-Path $Dest 'server'
if (Test-Path $serverDest) { Remove-Item -Recurse -Force $serverDest }
Copy-Item -Recurse (Join-Path $Src 'server') $Dest
Copy-Item -Force (Join-Path $Src 'tools\*.mjs'), (Join-Path $Src 'tools\package.json') (Join-Path $Dest 'tools')
Write-Host "✓ files installed to $Dest"

$EnvFile = Join-Path $Dest '.env'
if (-not (Test-Path $EnvFile)) { Copy-Item (Join-Path $Src '.env.example') $EnvFile }
icacls $EnvFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
if ($Token) {
  $secure = Read-Host 'Paste your Figma personal access token and press Enter' -AsSecureString
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  $lines = @(Get-Content $EnvFile | Where-Object { $_ -notmatch '^FIGMA_TOKEN=' }) + "FIGMA_TOKEN=$plain"
  [IO.File]::WriteAllText($EnvFile, ($lines -join "`n") + "`n", $Utf8)
  $plain = $null
  Write-Host "✓ token saved in $EnvFile"
}
if (-not (Select-String -Path $EnvFile -Pattern '^\s*(?:export\s+)?FIG_BRIDGE_SECRET=.*[^\s"'']' -CaseSensitive -Quiet)) {
  $secret = (node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $secret) { throw 'failed to generate FIG_BRIDGE_SECRET' }
  $existing = [IO.File]::ReadAllText($EnvFile, $Utf8)
  $sep = if ($existing.Length -gt 0 -and -not $existing.EndsWith("`n")) { "`n" } else { '' }
  [IO.File]::AppendAllText($EnvFile, "${sep}FIG_BRIDGE_SECRET=$secret`n", $Utf8)
  $secret = $null
}
icacls $EnvFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null

$ConfigFile = Join-Path $Dest 'config.json'
if (-not (Test-Path $ConfigFile)) { [IO.File]::WriteAllText($ConfigFile, "{}`n", $Utf8) }

$pluginDest = Join-Path $Dest 'plugin'
if (Test-Path $pluginDest) { Remove-Item -Recurse -Force $pluginDest }
$prevHome = $env:FIG_BRIDGE_HOME
$env:FIG_BRIDGE_HOME = $Dest
try {
  if ((Invoke-Native { node (Join-Path $Src 'scripts\build-plugin.mjs') $pluginDest }) -ne 0) {
    throw 'failed to build plugin'
  }
} finally {
  if ($null -eq $prevHome) { Remove-Item Env:FIG_BRIDGE_HOME -ErrorAction SilentlyContinue }
  else { $env:FIG_BRIDGE_HOME = $prevHome }
}

if ($WithCompare) {
  Push-Location (Join-Path $Dest 'tools')
  if ((Invoke-Native { npm install --no-fund --no-audit --silent }) -ne 0) { throw 'npm install failed' }
  if ((Invoke-Native { npx --yes playwright install chromium }) -ne 0) { throw 'Chromium installation failed' }
  Pop-Location
  Write-Host "✓ comparison and measurement tools installed in $Dest\tools"
}

if (-not $NoSkill) {
  foreach ($dir in Get-ChildItem -Directory (Join-Path $Src 'skill')) {
    $skill = Join-Path $HOME ".claude\skills\$($dir.Name)"
    New-Item -ItemType Directory -Force -Path $skill | Out-Null
    Copy-Item -Force (Join-Path $dir.FullName 'SKILL.md') $skill
    Write-Host "✓ skill $($dir.Name) installed to $skill"
  }
}

$server = Join-Path $Dest 'server\index.mjs'
if (Get-Command claude -ErrorAction SilentlyContinue) {
  Invoke-Native -Quiet { claude mcp remove fig-bridge -s user } | Out-Null
  if ((Invoke-Native -Quiet { claude mcp add fig-bridge -s user '--' node $server }) -ne 0) { throw "failed to register MCP. Run: claude mcp add fig-bridge -s user -- node `"$server`"" }
  Write-Host '✓ MCP registered in Claude Code (user scope)'
} else {
  Write-Host "! Claude Code not found. After installing it: claude mcp add fig-bridge -s user -- node $server"
}

Write-Host ''
Write-Host 'Last step, in Figma Desktop: Plugins > Development > Import plugin from manifest...'
Write-Host "  $(Join-Path $Dest 'plugin\manifest.json')"
Write-Host 'If you change "port" in config.json, run the installer again and re-import the plugin in Figma.'
