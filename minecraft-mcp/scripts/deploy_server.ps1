param(
    [switch]$FollowLogs
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$EnvPath = Join-Path $ProjectRoot ".env"

if (-not (Test-Path $EnvPath)) {
    throw ".env not found at $EnvPath. Run scripts\setup_local.ps1 first."
}

# Parse SSH_HOST and REMOTE_DIR from .env
$envMap = @{}
foreach ($line in Get-Content $EnvPath) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
    $parts = $trimmed -split '=', 2
    if ($parts.Length -eq 2) {
        $envMap[$parts[0].Trim()] = $parts[1].Trim()
    }
}

$SshHost = if ($envMap.ContainsKey("SSH_HOST")) { $envMap["SSH_HOST"] } else { "batyah-server" }
$RemoteDir = if ($envMap.ContainsKey("REMOTE_DIR")) { $envMap["REMOTE_DIR"] } else { "/home/misgav/python/minecraft-mcp" }

Write-Host "=== Deploying Docker Minecraft server to ${SshHost}:${RemoteDir} ==="

ssh -o BatchMode=yes $SshHost "mkdir -p '$RemoteDir/data' '$RemoteDir/backups' '$RemoteDir/phantom'"
if ($LASTEXITCODE -ne 0) { throw "SSH directory creation failed." }

scp -o BatchMode=yes `
    (Join-Path $ProjectRoot "server\docker-compose.yml") `
    (Join-Path $ProjectRoot "server\backup.sh") `
    $EnvPath `
    "${SshHost}:${RemoteDir}/"
if ($LASTEXITCODE -ne 0) { throw "SCP file transfer failed." }

scp -o BatchMode=yes `
    (Join-Path $ProjectRoot "server\phantom\Dockerfile") `
    "${SshHost}:${RemoteDir}/phantom/"
if ($LASTEXITCODE -ne 0) { throw "SCP phantom Dockerfile failed." }

ssh -o BatchMode=yes $SshHost "sed -i 's/\r$//' '$RemoteDir/backup.sh' '$RemoteDir/.env' '$RemoteDir/phantom/Dockerfile' && chmod 600 '$RemoteDir/.env' && chmod +x '$RemoteDir/backup.sh' && cd '$RemoteDir' && docker compose up -d --build"
if ($LASTEXITCODE -ne 0) { throw "Remote docker compose up failed." }

Write-Host "=== Docker Minecraft server started on $SshHost ==="
if ($FollowLogs) {
    ssh $SshHost "cd '$RemoteDir' && docker compose logs -f minecraft"
}
