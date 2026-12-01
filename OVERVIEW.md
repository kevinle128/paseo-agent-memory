Agent-Memory logs you in to Agent-Memory with your VTC mail account. While you are logged in, it attaches the Agent-Memory HTTP MCP server to each agent through the `agent.open.before` hook, and it writes configuration for the supported harnesses on the daemon host.

The MCP server is read-only. An agent can ask who you are in Agent-Memory, how Agent-Memory works, and questions about the wikis and code graphs of your teams. It shows nothing the Panel hides from you.

## Setup

The daemon host needs the VTC tailnet to reach the Agent-Memory Panel. The plugin repository is private, so the host also needs read access before it can be installed.

The plugin needs Paseo `>=0.16.0 <0.17.0`. The default Panel address is the VTC tailnet address. You can change it in the Connection section of the account screen. Plain `http` is accepted only for localhost.

## Account

Settings, then Plugins, then Agent-Memory, opens the `account` screen. Use it to log in, see the connection status, turn the agent-memory MCP on or off, and log out. Local skills are not listed here.

## Skill Hub

The sidebar item `agent-memory` opens the Skill Hub (`skill-hub`) with Dashboard, My skills, Team's plugin, Approvals, and Team health. A score stays empty until the period has at least 5 uses that already have a result, including a completed or abandoned one. The score divides completed results by those judged uses. Uses with no result yet stay in the use count and out of the score. Session success uses the same judged set. The period is the latest 7 or 30 days at the time the screen draws, including a use recorded a short moment ahead of this clock.

My skills lists every skill as a row. Under your own skills, **Installed plugins** lists the plugins that Claude Code installed on this machine, one collapsible row per plugin with its skills inside. Plugin skills are counted and scored like your own skills, and a `Skill` call named `<plugin>:<skill>` adds a use to that plugin skill. Only Claude Code plugins are listed: Codex and Cursor plugins are not. A plugin shows "Managed by Agent-Memory" and has no Publish button only when the team holds a plugin of that name whose skills are the same as the local ones; a different plugin with the same name keeps the button and a note names the team. While the plugin list is being read, or when it cannot be read, the plugin skills the last scan found still show, with Publish off. The plugin never edits or removes the copy that Claude Code installed.

### Upload to the team

Team's plugin has an **Upload** button, and the detail of a skill in My skills has **Publish to team**. Each plugin under Installed plugins has **Publish to team** too, and so does the detail of a plugin skill (it publishes the whole plugin, never one skill). All of them open one dialog. You pick a skill or a plugin, check the file list, pick the team when you are in more than one, and publish. The package goes to the team catalog right away, and every member gets it on the next sync. Only an admin of the team can publish: Agent-Memory refuses anyone else, and the dialog shows that. A member upload that waits for an admin is not built yet.

The source is a folder on this machine: typed as a path, found by the name of an installed skill, or, for a plugin Claude Code installed, found by its `<name>@<marketplace>` key in Claude Code's own plugin list (the screen never sends a path for it). The package is named after the plugin, not the version folder. A skill folder needs a `SKILL.md` at its top. A plugin folder needs one of the plugin manifests. A `.zip` file is not supported. Per upload the limits are 1000 files, 500 KB for a file and 10 MB in total, and an upload may take up to 60 seconds. Agent-Memory refuses a request body over `MEMORY_MAX_BODY_BYTES` (1 MiB by default, 16 MiB once the server sets it), and a binary file grows by a third when it is sent, so these limits depend on Core being set to 16 MiB. The limits are in `shared/publish.ts`; lower them again if the Core limit is lowered. A plugin that does not fit, or has no plugin manifest, keeps its Publish button off and says why. A skill that exists as a copy in several folders (for example a user folder and a workspace) is not uploaded by name, because the plugin cannot tell which copy you mean: choose Upload and type the path.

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

To list the plugins that Claude Code installed, the plugin reads `~/.claude/plugins/installed_plugins.json` and the install folders it names. An install folder counts only when it resolves inside `~/.claude/plugins`, and a link that leaves that folder is not followed. The plugin skills go to the local inventory like your own skills: harness, name, a relative path of the form `<plugin>/skills/<skill>/SKILL.md`, and a hash of `SKILL.md`. No file body, home path or key is part of it. The list of plugins and skills on the screen is read on this machine and is not sent.

An upload is the one case where the plugin sends file contents. It reads only the folder you chose, or the install folder of the plugin you chose, on the daemon host, and sends the files you left ticked, with your device key, to the Agent-Memory Panel. It never sends dotenv files (any name that starts or ends with `.env`), key files (`*.key`, `*.pem`, `id_*`, and similar), `.npmrc`, `.netrc`, a `.git` folder or file, `node_modules`, symbolic links, or a file over 500 KB, and the dialog lists them as skipped. Each file is checked again right before it is read, so a file swapped for a link after the list was made is refused. A file that appears in the folder after you checked the list is never sent: Publish stops and asks you to check the files again. The file list is the only thing to check by eye: a secret stored in a normal file name, such as `config.json`, is not detected.

A tool that did not finish setup shows the failed step and a short reason on the account screen. Install hook or Try again runs that tool again. A tool you install after logging in is not set up automatically.

While an agent is open, the plugin sends the device key to the Panel MCP server as the `x-tdai-user-key` header. Claude, Codex, and omp receive that entry from the `agent.open.before` hook. Antigravity reads it from its own config file. The account screen has a switch, "Turn on the agent-memory MCP". It stays on until you turn it off, and a change applies the next time an agent opens.

The hook reads local files only. When you are logged out, the key has expired, or the saved address no longer matches the login, agents open without the MCP entry.
