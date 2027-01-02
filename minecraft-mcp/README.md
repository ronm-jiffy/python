# minecraft-mcp

Self-contained Minecraft dual-MCP project for controlling a Dockerized home PaperMC server on **`batyah-server` (`10.0.1.238`)** from your laptop while playing on **PS5** from the couch.

- **Local Laptop (`C:\Python\minecraft-mcp`)**:
  - `minecraft-rcon`: Python FastMCP server (`.venv\`) for instant bulk builds, commands, teleports, items, and world backups.
  - `minecraft-bot`: Mineflayer Bot MCP (`BatyahBot`, `.runtime\node\`) via `bot_mcp\launcher.mjs` (Option A `yuniko` active; Option B `companion` slot pre-wired with zero config changes).
- **Home Server (`batyah-server:~/projects/minecraft-mcp`)**:
  - Dockerized PaperMC (`itzg/minecraft-server:java21`) with auto-installed `Geyser`, `Floodgate`, `ViaVersion`, and `ViaBackwards`.

## Quick Start

1. **Install local runtimes** (self-contained `.venv` + portable Node.js + Option A bot):
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\Python\minecraft-mcp\scripts\setup_local.ps1
   ```
2. **Deploy Docker Minecraft server to `batyah-server`**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\Python\minecraft-mcp\scripts\deploy_server.ps1
   ```
3. **Verify RCON MCP + `BatyahBot`**:
   ```powershell
   C:\Python\minecraft-mcp\.venv\Scripts\python.exe C:\Python\minecraft-mcp\scripts\verify.py
   ```

## Connect from PS5 (No Mobile App Needed)
`batyah-server` runs **`minecraft-phantom`** (`jhead/phantom`) directly in Docker on the host LAN interface (`19132/UDP`), broadcasting the server as a native LAN game:
1. Make sure your PS5 is on the same home Wi-Fi/LAN as `batyah-server` (`10.0.1.x`).
2. On PS5, open **Minecraft** -> **Play** -> **Friends** tab.
3. Under **LAN Games**, join **Local AI Minecraft Server** directly!

## Upgrading to Option B (Survival Companion / Bodyguard) Later
1. Implement the autonomous companion bot in `bot_mcp/companion/src/index.mjs` (see `bot_mcp/companion/README.md`).
2. Change one line in `.env`:
   ```env
   BOT_PROVIDER=companion
   ```
3. No changes to `mcp_config.json` are needed.

## Security & Backups
- **LAN only:** Do **not** port-forward `25565`, `19132`, or `25575` on your router (`online-mode=false`).
- **World backups:** Ask the agent to run `backup_world` (or run `ssh batyah-server /home/misgav/projects/minecraft-mcp/backup.sh`) before major builds.
