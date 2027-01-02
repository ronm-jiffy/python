# AGENTS.md — Monorepo Workspace Rules (`/home/misgav/projects`)

## Cross-Project Coordination via `PM_NOTES.md`
Every project folder in this repository contains a `PM_NOTES.md` file managed by the Project Manager (plus the root `PM_NOTES.md` master board):
1. **On session start:** Read `<project>/PM_NOTES.md` to check the project's current status (`ACTIVE` / `PRIORITY 2` / `PAUSED` / `DEEP SLEEP`), open tasks, known bugs, and `Inbox` messages from other projects.
2. **Respect `DEEP SLEEP` / `PAUSED`:** Do not start stopped containers (`suno_sync`, `minecraft-mcp`) or modify `DEEP SLEEP` projects (`transaction-summary`) unless the user explicitly asks to wake them up.
3. **On session end:** Mark completed tasks `[x]` (with date) in `<project>/PM_NOTES.md`, and write any new bugs, port/API changes, or requests for sibling projects under `Outbox` so the Project Manager can relay them across folders.
