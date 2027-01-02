# Roblox Studio MCP Plugin

Connects Antigravity to Roblox Studio's built-in MCP server.

## Setup

1. Open **Roblox Studio** and open a place.
2. Open the **Assistant** panel, click **`...`** (options menu), and select **Manage MCP Servers** (or **Settings > MCP Servers**).
3. Toggle on **Enable Studio as MCP server**.
   - On Windows, this enables `%LOCALAPPDATA%\Roblox\mcp.bat`.
4. Reload or restart Antigravity so it picks up the workspace plugin from `.agents/plugins.json` (pointing to this `roblox-mcp/` directory) and connects to the `roblox-studio` MCP server.

## Files

- `plugin.json` — Antigravity plugin manifest.
- `mcp_config.json` — Launches Roblox Studio's local stdio MCP wrapper (`%LOCALAPPDATA%\Roblox\mcp.bat`).
