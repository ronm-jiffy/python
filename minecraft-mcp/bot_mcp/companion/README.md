# Option B — Autonomous Survival Companion (`BatyahBot`) [Prepared Slot]

This directory is isolated from `bot_mcp/yuniko/` so Option B can be built and enabled later with **zero dependency conflicts** and **zero changes to `mcp_config.json`**.

## How Switching Works
In `C:\Python\minecraft-mcp\.env`:
- **Option A (active now):** `BOT_PROVIDER=yuniko`
- **Option B (future):** `BOT_PROVIDER=companion`

`bot_mcp/launcher.mjs` reads `BOT_PROVIDER` and automatically launches `bot_mcp/companion/src/index.mjs` with the same CLI flags (`--host`, `--port`, `--username BatyahBot`).

## Planned Option B Stack
- `mineflayer` — core bot protocol
- `mineflayer-pathfinder` — A* navigation, following, and escaping hazards
- `mineflayer-pvp` — hostile mob combat & player bodyguard mode
- `mineflayer-auto-eat` — automatic eating when food/health drops
- `@modelcontextprotocol/sdk` — MCP stdio server

## Planned Autonomous Tool Contract
| Tool | Behavior |
| :--- | :--- |
| `guard_player(player, radius=12)` | Follow player, equip best weapon/armor, attack nearby hostile mobs, auto-eat |
| `follow_player(player, distance=3)` | Follow player continuously without attacking |
| `stay()` | Stop movement/combat and wait in place |
| `auto_hide_at_night(enabled)` | Seek shelter or dig a safe hideout at sunset |
| `gather_resource(block, count)` | Mine/chop in the background and bring items back |
| `bot_status()` | Return health, food, position, inventory summary, and current mode |
