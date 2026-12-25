# Hot Potato — Roblox Game ("תופסת בוערת")

A 4-player (multiplayer + AI bots) Hot Potato arena game built in Roblox Studio.

## Features (v2)
- **Elevated Lobby** with panoramic glass viewing window that swaps the Arena live outside the window when map voting closes, plus Shop booth, Rules board, and **READY button** (instant 3s match start when all real players click READY).
- **6 Playable Maps** stored in `ServerStorage.Maps` with unique per-map background music:
  1. **Classic Warehouse** (`Classic`, 20s) — compact maze, center platform, stairs, spaced crates.
  2. **Mega Arena** (`Mega`, 30s) — large 100×100 colosseum with 4 watchtowers and sky bridges.
  3. **Spiral Maze** (`Spiral`, 20s) — concentric spiral rings with shortcut gates.
  4. **Moving Factory** (`Factory`, 22s) — moving elevators and sliding blast walls.
  5. **Sky Bridges** (`Sky`, 20s) — floating islands, Jump Pads, and fall-to-spawn 2s freeze/dizzy penalty.
  6. **Neon Park** (`Neon`, 20s) — cyber pillars and Speed Boost Pads.
- **Map Voting System** (`VoteManager` + `VoteUI`): real players vote during Lobby (bots don't vote), majority wins.
- **3-Round Elimination Loop**: Morning (Round 1) → Evening (Round 2) → Night with **flashing emergency lights** (Round 3).
- **Explosive Elimination**: victim shatters into flying pieces and respawns cleanly in the Lobby after 2.5s; survivors teleport back to their assigned Arena Spawn Pads between rounds.
- **Audio Polish**: per-map BGM with automatic **Audio Ducking** in the last 5 seconds so the escalating C4 bomb beep cuts through clearly, plus Fire Whoosh pass SFX, Explosion, and Coin chimes.
- **Lobby Shop**: Luck upgrades (weighted random potato assignment) + 5 Skins.
- **AI Bots**: Auto-fills matches to 4 contestants using `PathfindingService` and per-map waypoints.

## Structure
- `src/` — Exported Luau source scripts from Roblox Studio (`ReplicatedStorage`, `ServerScriptService`, `StarterGui`, `StarterPlayerScripts`).
- `catch.rbxl` — Local Roblox place snapshot.
