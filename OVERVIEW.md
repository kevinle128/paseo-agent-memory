Agent-Memory logs you in to Agent-Memory with your VTC mail account. While you are logged in, it attaches the Agent-Memory HTTP MCP server to each agent through the `agent.open.before` hook, and it writes configuration for the supported harnesses on the daemon host.

The MCP server is read-only. An agent can ask who you are in Agent-Memory, how Agent-Memory works, and questions about the wikis and code graphs of your teams. It shows nothing the Panel hides from you.

## Setup

The daemon host needs the VTC tailnet to reach the Agent-Memory Panel. The plugin repository is private, so the host also needs read access before it can be installed.

The plugin needs Paseo `>=0.16.0 <0.17.0`. The default Panel address is the VTC tailnet address. You can change it in the Connection section of the account screen. Plain `http` is accepted only for localhost.

## Account

Settings, then Plugins, then Agent-Memory, opens the `account` screen. Use it to log in, see the connection status, turn the agent-memory MCP on or off, and log out. Local skills are not listed here.

## Skill Hub

The sidebar item `agent-memory` opens the Skill Hub (`skill-hub`) with Dashboard, My skills, Team's plugin, Approvals, and Team health. A score stays empty until the period has at least 5 uses that already have a result, including a completed or abandoned one. The score divides completed results by those judged uses. Uses with no result yet stay in the use count and out of the score. Session success uses the same judged set. The period is the latest 7 or 30 days at the time the screen draws, including a use recorded a short moment ahead of this clock.

Log in once per machine in the browser with your VTC mail. The login lasts 7 days and renews when you log in again. If your account is not in a team yet, the screen waits for an admin and connects after approval.

## What it reads and sends

The plugin stores your email and device key in `~/.paseo/plugin-data/paseo-agent-memory/`. The key file is private to the daemon host. Log out deletes it. Removing the plugin keeps it.

On a new login the plugin writes harness configuration for the tools installed on the machine:

- Claude Code: `~/.claude/settings.json`
- Codex: `config.toml` under `$CODEX_HOME` or `~/.codex`
- omp: `models.yml` in the omp agent directory
- Antigravity: `~/.agent-memory/antigravity.url`, the shell profile block, and `~/.gemini/config/mcp_config.json`

It copies each existing file to a backup before it changes the file. Other settings in those files are kept. Log out removes the entries the plugin added.

`~/.agent-memory/skills` and `~/.agent-memory/plugins` are a local catalog. While you are logged in, on startup, on login, and before a local inventory scan, the plugin pulls the team catalog into that directory, then links or copies it into Claude Code, Codex, Antigravity, and Cursor when those tools are installed. An existing file the plugin does not own is left alone. Removing a team entry removes only the directory this sync installed and the link or copy this catalog created. The local-inventory report includes Cursor. A Paseo turn that reads a local `SKILL.md` or calls the `Skill` tool sends a usage event through `agent.turn.after`. A CLI or IDE session outside Paseo has no file-read hook here, so it does not send usage unless it calls `/api/v1/skill/usage/record`.

A tool that did not finish setup shows the failed step and a short reason on the account screen. Install hook or Try again runs that tool again. A tool you install after logging in is not set up automatically.

While an agent is open, the plugin sends the device key to the Panel MCP server as the `x-tdai-user-key` header. Claude, Codex, and omp receive that entry from the `agent.open.before` hook. Antigravity reads it from its own config file. The account screen has a switch, "Turn on the agent-memory MCP". It stays on until you turn it off, and a change applies the next time an agent opens.

The hook reads local files only. When you are logged out, the key has expired, or the saved address no longer matches the login, agents open without the MCP entry.
