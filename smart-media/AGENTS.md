# smart-media — Agent Workspace Rules

## Cross-Project Coordination (`PM_NOTES.md`)
- Always read `PM_NOTES.md` at the start of a session for open tasks, known bugs, and messages (`Inbox`) from sibling projects.
- When finishing a task or changing an interface/port/tool, mark `[x]` in `PM_NOTES.md` and write a short note under `Outbox` so the Project Manager can relay it to other projects.

## Living Document (`gaps-report`) Workflow
- **Source of truth in Google Drive:** `antigravity/smart-media/gaps-report` (Google Doc ID: `1u51BnKWp2AUD64f4KxdtplWW_TBRhmzk12kK7CIojW4`).
- **Read ONLY unimplemented items:** Whenever reading `gaps-report`, ignore all items already marked `✅ [DONE]` (or `[בוצע]`) unless the user explicitly asks to revisit them or investigate a regression. Focus strictly on open / unimplemented items.
- **Keep `gaps-report` updated:** After implementing, verifying (tests on NUC), and deploying any bug fix or feature from `gaps-report`, update the document in-place to mark those items `✅ [DONE]` (with date + brief technical note) and append a concise entry to the Changelog section.
- **Follow the document's engineering guidelines:** Always investigate root causes independently, perform a brief Revision before major architectural phases, and write automated regression tests for every fix/feature.

## NUC Deployment & Safety Rules
- Always connect to the NUC by hostname **`misgav@batyah-server`** (never hardcode IP in SSH/SCP so DHCP IP changes are handled automatically). **Exception:** If already running directly on `batyah-server` (`hostname` == `batyah-server`), run commands locally instead of `ssh misgav@batyah-server` (which hangs on loopback host-key check).
- **Never interrupt active TV playback:** Always check `curl -s http://127.0.0.1:8088/api/status` on `misgav@batyah-server` before restarting Uvicorn. Only restart when status is `idle`, `stopped`, or `error` (otherwise ask the user first).
- Strictly **zero video transcoding** (`-c:v copy` always) for Samsung QE65Q80T (`10.0.1.197`).
- Keep the server lean and run the full test suite (`.venv/bin/python -m unittest discover -s tests -q`) on the NUC after every backend change.
