# `minecraft-mcp` Architecture Design

Self-contained project in **`C:\Python\minecraft-mcp`** for controlling a Dockerized home Minecraft server on **`batyah-server` (`10.0.1.238`)** from your **Windows laptop** while playing on **PS5** from the couch.

- **Local PC (Laptop):** Runs both MCP servers (`minecraft-rcon` in Python + `minecraft-bot` in portable Node.js) locally via stdio inside `C:\Python\minecraft-mcp`. Nothing is stored in `C:\Users`.
- **Home Server (`batyah-server`):** Runs only the Dockerized PaperMC server (+ Geyser, Floodgate, ViaVersion, ViaBackwards) inside `~/python/minecraft-mcp`.

---

## 1. System Topology (Couch + PS5 + Laptop)

```text
┌─────────────────────────────────────────────────────────────┐
│  Laptop (Windows) — C:\Python\minecraft-mcp                 │
│  Antigravity Agent                                          │
│    ├── [stdio] minecraft-rcon  (.venv Python FastMCP)       │
│    │            └── RCON TCP ───────────────────┐           │
│    └── [stdio] minecraft-bot   (.runtime/node)  │           │
│                 └── Mineflayer TCP (AIBot) ──┐  │           │
└──────────────────────────────────────────────┼──┼───────────┘
                                               │  │
┌──────────────────────────────────────────────┼──┼───────────┐
│  PS5 (Bedrock on LAN)                        │  │           │
│    └── Phone LAN Proxy (MCServerConnector)   │  │           │
│         └── UDP 19132 ────────────────────┐  │  │           │
└───────────────────────────────────────────┼──┼──┼───────────┘
                                            ▼  ▼  ▼
┌─────────────────────────────────────────────────────────────┐
│  batyah-server (Ubuntu, 10.0.1.238)                         │
│  ~/python/minecraft-mcp/docker-compose.yml                  │
│    └── container: minecraft (itzg/minecraft-server:java21)  │
│          ├── PaperMC (2G–4G RAM, online-mode=false)         │
│          ├── Ports: 25565/TCP, 19132/UDP, 25575/TCP (LAN)   │
│          ├── Modrinth plugins (auto-installed):             │
│          │     • Geyser-Spigot    (Bedrock <-> Java)        │
│          │     • Floodgate-Spigot (PS5 auth, no Java acct)  │
│          │     • ViaVersion       (newer client compat)     │
│          │     • ViaBackwards     (Mineflayer compat)       │
│          └── Volumes: ./data -> /data, ./backups -> /backups│
└─────────────────────────────────────────────────────────────┘
```

---

## 2. Self-Contained Folder Structure (`C:\Python\minecraft-mcp`)

```text
C:\Python\minecraft-mcp\
├── ARCHITECTURE.md           # This design document
├── README.md                 # Setup, deploy, PS5 connection & couch usage guide
├── .gitignore                # Ignores .env, .venv/, .runtime/, node_modules/, data/, backups/
├── .env.example              # MINECRAFT_HOST=10.0.1.238, RCON_PASSWORD, MEMORY, MC_VERSION
├── pyproject.toml            # Python project & dependencies (mcp, pydantic)
├── plugin.json               # Antigravity plugin manifest (same pattern as C:\Python\roblox-mcp)
├── mcp_config.json           # Local stdio configs for minecraft-rcon and minecraft-bot
├── src\
│   └── minecraft_mcp\
│       ├── __init__.py
│       ├── rcon_client.py    # Pure-Python async Source RCON protocol client (no C deps)
│       └── server.py         # Local Python FastMCP server (stdio)
├── bot_mcp\
│   └── package.json          # Local install of github:yuniko-software/minecraft-mcp-server
├── server\                   # Deployed to batyah-server:~/python/minecraft-mcp
│   ├── docker-compose.yml    # itzg/minecraft-server:java21 (Paper + Geyser/Floodgate/Via*)
│   └── backup.sh             # Safe RCON save-off/save-all -> tar.gz to ./backups/ -> save-on
├── scripts\
│   ├── setup_local.ps1       # Creates .venv (Python) + portable Node.js in .runtime\node\ + installs bot_mcp
│   ├── deploy_server.ps1     # Syncs server\ & .env to batyah-server:~/python/minecraft-mcp & runs docker compose up -d
│   └── verify.py             # End-to-end test from laptop (RCON /list & /time, scoped /fill, port checks)
├── .venv\                    # (gitignored) Self-contained Python virtualenv
└── .runtime\node\            # (gitignored) Self-contained portable Node.js for minecraft-bot
```

---

## 3. Component Design

### A. Home Server (`server/docker-compose.yml` on `batyah-server`)
- **Image:** `itzg/minecraft-server:java21`
- **Key settings:**
  - `EULA: "TRUE"`
  - `TYPE: "PAPER"`
  - `VERSION: "${MINECRAFT_VERSION:-LATEST}"`
  - `INIT_MEMORY: "2G"`, `MAX_MEMORY: "4G"`
  - `ONLINE_MODE: "FALSE"` (enables local `AIBot` on LAN)
  - `ENABLE_RCON: "TRUE"`, `RCON_PORT: "25575"`, `RCON_PASSWORD: "${RCON_PASSWORD}"`
  - `MOTD: "Local AI Minecraft Server"`
  - `MODRINTH_PROJECTS: "geyser,floodgate,viaversion,viabackwards"`
- **Exposed LAN ports on `10.0.1.238`:**
  - `25565/TCP` — Java clients & local `minecraft-bot` (`AIBot`)
  - `19132/UDP` — PS5 / Bedrock via Geyser
  - `25575/TCP` — RCON for local `minecraft-rcon` on the laptop (LAN only)
- **Persistence:** `./data:/data` and `./backups:/backups` inside `~/python/minecraft-mcp` on `batyah-server`.

### B. Local Python RCON MCP (`src/minecraft_mcp/`)
Runs directly on the Windows laptop inside `C:\Python\minecraft-mcp\.venv` (compatible with Python 3.10+).
- **Pure-Python RCON client (`rcon_client.py`):** Implements the Source RCON binary protocol over asyncio TCP (`10.0.1.238:25575`) with automatic reconnect and multi-packet response handling.
- **Couch-friendly MCP Tools (`server.py`):**
  - `server_status` — online check, player list, current world time
  - `list_players` — lists connected players (including Floodgate PS5 names like `.PlayerName`)
  - `get_player_position(player)` — queries player coordinates via `/data get entity` so the agent can build right in front of you!
  - `run_command(command)` — execute any Minecraft server command
  - `set_block(x, y, z, block)` — place a single block
  - `fill_blocks(x1, y1, z1, x2, y2, z2, block, mode="replace")` — bulk `/fill` with safety cap (default max 32,768 blocks per call)
  - `summon_entity(entity, x, y, z, nbt="")` — spawn mobs/entities
  - `give_item(player, item, count=1)` — give items directly to your PS5 player
  - `teleport_player(target, x, y, z)` — teleport player or bot
  - `set_time(time)` / `set_weather(weather)` — change time (`day`, `night`, ticks) or weather (`clear`, `rain`, `thunder`)
  - `say(message)` — broadcast a chat message onto your PS5 screen
  - `backup_world(label="")` — triggers safe `backup.sh` on `batyah-server` over SSH before major builds

### C. Local Bot MCP (`bot_mcp/` + `.runtime/node/`)
- Uses a provider-agnostic launcher (`bot_mcp/launcher.mjs`) driven by `BOT_PROVIDER` in `.env` so `mcp_config.json` never needs to change when upgrading:
  - **Option A (`BOT_PROVIDER=yuniko`, active):** Runs `github:yuniko-software/minecraft-mcp-server` isolated in `bot_mcp/yuniko/` via portable Node.js in `.runtime/node/`.
  - **Option B (`BOT_PROVIDER=companion`, prepared slot):** Reserved isolated package in `bot_mcp/companion/` for a future autonomous Survival companion (`mineflayer-pathfinder`, `mineflayer-pvp`, `mineflayer-auto-eat`) with `guard_player`, `follow_player`, `stay`, `auto_hide_at_night`, and `gather_resource`.
- Connects to `10.0.1.238:25565` with `--username BatyahBot`.

### D. Antigravity Plugin Integration (`plugin.json` + `mcp_config.json`)
Follows the exact same pattern as `C:\Python\roblox-mcp`:
```json
{
  "mcpServers": {
    "minecraft-rcon": {
      "command": "C:\\Python\\minecraft-mcp\\.venv\\Scripts\\python.exe",
      "args": ["-m", "minecraft_mcp.server"]
    },
    "minecraft-bot": {
      "command": "C:\\Python\\minecraft-mcp\\.runtime\\node\\node.exe",
      "args": ["C:\\Python\\minecraft-mcp\\bot_mcp\\launcher.mjs"]
    }
  }
}
```

---

## 4. Security & Safety

- **LAN only:** Never port-forward `25565`, `19132`, or `25575` on the home router (`online-mode=false`).
- **Credentials in `.env` only:** `RCON_PASSWORD` is generated locally, stored in gitignored `.env`, and read by both `server/docker-compose.yml` and `src/minecraft_mcp/server.py`.
- **Backup before mass edits:** `backup_world` snapshots `world`, `world_nether`, and `world_the_end` cleanly on `batyah-server` before big builds.

---

## 5. Verification Plan

1. Deploy `server/docker-compose.yml` to `batyah-server:~/python/minecraft-mcp` and confirm PaperMC + `Geyser`, `Floodgate`, `ViaVersion`, `ViaBackwards` reach `Done!`.
2. Run `scripts/setup_local.ps1` on the laptop to build `.venv` and `.runtime\node` inside `C:\Python\minecraft-mcp`.
3. Run `scripts/verify.py` from the laptop:
   - Verify RCON TCP `10.0.1.238:25575` (`/list`, `/time query daytime`).
   - Verify scoped `/fill` test pad near spawn.
   - Verify `AIBot` connects over `10.0.1.238:25565` and appears in `/list`.
4. Connect from PS5 via mobile LAN proxy (`MCServerConnector` -> `10.0.1.238:19132`) under *Friends -> LAN Games*.
