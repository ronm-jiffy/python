param(
    [switch]$ForceNodeDownload
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

Write-Host "=== Setting up self-contained minecraft-mcp in $ProjectRoot ==="

# 1. Create .env from .env.example with a strong random RCON password if missing
$EnvPath = Join-Path $ProjectRoot ".env"
if (-not (Test-Path $EnvPath)) {
    $bytes = New-Object byte[] 18
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $rconPass = [Convert]::ToBase64String($bytes) -replace '[+/=]', ''
    $template = Get-Content (Join-Path $ProjectRoot ".env.example") -Raw
    $envContent = $template -replace 'MINECRAFT_RCON_PASSWORD=.*', "MINECRAFT_RCON_PASSWORD=$rconPass"
    Set-Content -Path $EnvPath -Value $envContent -Encoding UTF8 -NoNewline
    Write-Host "[1/4] Generated $EnvPath with a strong random RCON password."
} else {
    Write-Host "[1/4] Using existing $EnvPath."
}

# 2. Self-contained Python virtualenv (.venv)
$VenvDir = Join-Path $ProjectRoot ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
if (-not (Test-Path $VenvPython)) {
    Write-Host "[2/4] Creating Python virtualenv at $VenvDir..."
    python -m venv $VenvDir
} else {
    Write-Host "[2/4] Virtualenv already exists at $VenvDir."
}

$PipCache = Join-Path $ProjectRoot ".runtime\pip-cache"
New-Item -ItemType Directory -Force -Path $PipCache | Out-Null
$env:PIP_CACHE_DIR = $PipCache

Write-Host "      Installing minecraft-mcp Python dependencies..."
& $VenvPython -m pip install --upgrade pip setuptools wheel --quiet
if ($LASTEXITCODE -ne 0) { throw "pip upgrade failed with exit code $LASTEXITCODE" }
& $VenvPython -m pip install -e $ProjectRoot --quiet
if ($LASTEXITCODE -ne 0) { throw "pip install -e . failed with exit code $LASTEXITCODE" }
Write-Host "      Python RCON MCP ready."

# 3. Self-contained portable Node.js in .runtime\node
$RuntimeDir = Join-Path $ProjectRoot ".runtime"
$NodeDir = Join-Path $RuntimeDir "node"
$NodeExe = Join-Path $NodeDir "node.exe"
$NpmCmd = Join-Path $NodeDir "npm.cmd"

if ($ForceNodeDownload -or -not (Test-Path $NodeExe)) {
    Write-Host "[3/4] Downloading portable Node.js v22 LTS into $NodeDir..."
    New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
    $index = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" -UseBasicParsing
    $lts = $index | Where-Object { $_.version -like "v22.*" -and ($_.files -contains "win-x64-zip") } | Select-Object -First 1
    if (-not $lts) {
        throw "Could not find a Node.js v22 win-x64 zip release."
    }
    $ver = $lts.version
    $zipName = "node-$ver-win-x64.zip"
    $zipUrl = "https://nodejs.org/dist/$ver/$zipName"
    $zipPath = Join-Path $RuntimeDir $zipName

    Write-Host "      Fetching $zipUrl..."
    & curl.exe -fSL --retry 3 -o $zipPath $zipUrl
    if ($LASTEXITCODE -ne 0) { throw "Failed to download Node.js from $zipUrl" }
    if (Test-Path $NodeDir) { Remove-Item -Recurse -Force $NodeDir }
    $extracted = Join-Path $RuntimeDir "node-$ver-win-x64"
    if (Test-Path $extracted) { Remove-Item -Recurse -Force $extracted }
    & tar.exe -xf $zipPath -C $RuntimeDir
    if ($LASTEXITCODE -ne 0) { Expand-Archive -Path $zipPath -DestinationPath $RuntimeDir -Force }
    Rename-Item -Path $extracted -NewName "node"
    Remove-Item -Force $zipPath
    Write-Host "      Installed portable Node.js $ver at $NodeDir."
} else {
    $nodeVer = & $NodeExe -v
    Write-Host "[3/4] Portable Node.js $nodeVer already present at $NodeDir."
}

# 4. Install Option A Bot MCP (yuniko-software/minecraft-mcp-server) inside bot_mcp\yuniko
$YunikoDir = Join-Path $ProjectRoot "bot_mcp\yuniko"
$NpmCache = Join-Path $RuntimeDir "npm-cache"
New-Item -ItemType Directory -Force -Path $NpmCache | Out-Null

Write-Host "[4/4] Installing Option A Bot MCP dependencies in $YunikoDir..."
$env:PATH = "$NodeDir;$env:PATH"
$env:npm_config_cache = $NpmCache
Push-Location $YunikoDir
try {
    & $NpmCmd install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) {
        throw "npm install failed with exit code $LASTEXITCODE"
    }
} finally {
    Pop-Location
}

Write-Host "=== Local setup complete! Everything is self-contained inside $ProjectRoot ==="
