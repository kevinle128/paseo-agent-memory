# paseo-agent-memory

Paseo plugin that logs a person in to Agent-Memory with their VTC mail account
(device login) and keeps a per-device Agent-Memory key in a private file on the
daemon host.

Fork-only: install it from a directory or this Git repo, never from the gallery.
It requires Paseo `>=0.16.0 <0.17.0`.

## Install

```bash
paseo plugin install github:kevinle128/paseo-agent-memory
paseo plugin ls   # paseo-agent-memory must be running
```

The repo is private: the daemon host needs Git access to `kevinle128`. The Paseo host
must also reach the Agent-Memory Panel (`https://am.vtczone.vn`, public address).

## What it does

- Settings > Plugins > Agent-Memory > Account: "Log in with VTC mail", browser
  login, then "Connected".
- A person who is not in a team yet sees "Waiting for an admin" and is connected
  automatically after approval, even if the screen was closed.
- The key is stored in `<PASEO_HOME>/plugin-data/paseo-agent-memory/credential.json`
  (file mode 0600, directory 0700). It is never stored in plugin settings.
  Removing the plugin keeps the file; "Log out" deletes it.
- Default address is the VTC Agent-Memory Panel `https://am.vtczone.vn`
  (public address; the old tailnet address `https://vtc.taildae6a9.ts.net:8126` is read as this default, so a
  host that saved it moves to the public address and logs in again). Change it in the Connection section of the screen for another server.
  Plain `http` is accepted only for `localhost`, `127.0.0.1` and `[::1]`.
  The address must match exactly what the login link carries, so type it the same way
  every time: the login link is checked against the configured address and a different
  host name, port or scheme is refused.
- Vietnamese strings are complete, but the Paseo app has no `vi` language yet, so
  the screen shows English until the fork adds it.

## Tool setup (Claude Code, Codex, omp, Antigravity)

When a login issues a **new** key (first login, or a reinstall; a renewal keeps the key and
does nothing), the plugin sets up every supported tool that is installed on the machine at that
moment. It gives the same result as the Agent-Memory Guide page and `setup/hooks.sh`:

| Tool | Provider and key | Project hook |
|---|---|---|
| Claude Code | none: the plugin writes no `ANTHROPIC_BASE_URL` or `ANTHROPIC_AUTH_TOKEN`, and removes the old ones | installer `--client claude-code` |
| Codex | none: the plugin writes no `team-proxy` provider, and removes the old one | installer `--client codex` |
| omp | none: the plugin writes no provider region in `models.yml`, and removes the old one | installer `--client omp` |
| Antigravity (agy) | none: the plugin adds the `agent-memory` MCP server to `~/.gemini/config/mcp_config.json` (see below), runs no installer, and removes the old `~/.agent-memory/antigravity.url` and shell profile block | none |

- **Old proxy route.** Earlier versions wrote the proxy route into Claude Code, Codex, omp and Antigravity. The clients now call their
  providers directly, so at every start of the plugin, and again when a login sets the tools up, the plugin looks for
  that route and removes it: the Claude Code env pair, the Codex `model_provider = "team-proxy"` line (also inside a
  profile) and `[model_providers.team-proxy]` table, the marked provider region (`memory-anthropic`, `memory-responses`, `memory-chat`) in the omp `models.yml` (the file is deleted when the region was all it held; omp has no default-model setting from the plugin to restore), the Antigravity URL file and the gateway block in `~/.zshrc` and
  `~/.bashrc`. A route counts as old when it points at the proxy address in the plugin record, whatever key it holds. A
  base URL or provider of the user that points elsewhere is never touched. The file is backed up first, nothing else in
  it changes (Claude Code settings are written again as 2-space JSON), and one log line per tool says what was
  removed. The proxy address stays in the record because memory recall uses it. Hooks that the installer wrote earlier
  may find no route in the client file and then do nothing.
- **Proxy address.** Read from the Panel: `GET <panel>/api/v1/meta/instances` (public) and the
  `proxy_endpoint` of the configured instance. If the Panel gives none, nothing is set up.
- **Installed** means the CLI (`claude`, `codex`, `omp`, `agy`) is an executable on `PATH` or in a
  usual install directory, or the tool's own config directory exists (`~/.claude`, `$CODEX_HOME` or
  `~/.codex`, `$PI_CODING_AGENT_DIR` or `~/.omp/agent`, `~/.gemini/antigravity-cli`).
- **Backups.** Every existing file is copied to `<file>.agent-memory-backup-<time>` before the
  plugin changes it. Other settings are kept. A file that cannot be edited safely (invalid JSON, a
  Codex top-level `profile`, CRLF in `models.yml`) is left as it is and shown as not set up.
- **Key handling.** The key is never put in a process argument. The installer never gets it.
  No tool file holds the key any more.
  When a hook install fails, the account screen can show the last lines of the installer's error
  after the key, tokens and the home directory have been removed. Those lines stay in the plugin
  process only. They are not written to the plugin log.
- **Record.** `<plugin data dir>/harness.json` (no key, no installer output) lists what was set up,
  including the step and short error code when a client did not finish. The account screen shows it.
  A tool that is not fully set up has Install hook or Try again, which runs that tool again.
  A tool installed later is not set up automatically: follow the Guide steps for it.
- **Log out.** After the server accepts the log out, the plugin removes what it added: the entries
  above and the project hook (installer `--uninstall`). An entry the user changed since is kept and
  shown on the screen. Backups are not restored and are not deleted. If the installer cannot be
  reached at log out, the hook stays and the screen says so.

## Local skills and plugins

`~/.agent-memory/skills/<name>` and `~/.agent-memory/plugins/<name>` are the local catalog. On startup, when a login connects, before each local inventory scan, and when the background check of the team catalog (below) finds a change, the plugin publishes that catalog to the tools installed on the machine:

- A team plugin is installed only after you press **Install** on its card in the hub (or after you uploaded it). **Upload** there lists the plugins found on this machine to choose from; there is no folder path to type. An upload, and a skill added to a team plugin, do not send compiled Python files (`*.pyc`, or any file in a Python cache folder): the file list shows them as left out. Every sync then updates it (also when the version a tool runs differs from the version in the plugin's manifest), and **Uninstall** removes it from every tool. All four tools follow the same steps (find the plugin, remove a same-name copy this plugin did not install, install or update the team copy, record it, remove it when it leaves the catalog); each tool only supplies how to list, install and remove.
- Claude Code and Codex install a team plugin as a full plugin (skills, hooks, commands, MCP) through a local marketplace named `agent-memory-team` that this plugin keeps in `~/.agent-memory/marketplaces/<tool>` and registers with the tool itself (`claude plugin marketplace add`, `codex plugin marketplace add`). The plugin runs `claude plugin install|update|uninstall` and `codex plugin add|remove` for the team plugins, so nobody adds a marketplace by hand. A plugin installed this way is not also linked: the skill links of an earlier pull are removed. A same-name plugin from another marketplace is uninstalled (`claude plugin uninstall --keep-data`, `codex plugin remove`), also when it is switched off, never disabled, and not restored later. If that uninstall fails, the team copy that is already installed is still updated, and the hub shows the failed tool until a later sync removes the other copy. When a Codex marketplace other than `agent-memory-team` cannot be listed, the team copy that is already installed is still updated. A first install waits until that marketplace lists again, and no other copy is removed for it in that time. Codex needs `.codex-plugin/plugin.json` in the plugin.
- When the `claude` or `codex` command is missing, when the plugin cannot be installed there (no Codex manifest), and for plugins that are not a team install, Claude Code reads a skill symlink in `~/.claude/skills` (a plugin with `.claude-plugin/plugin.json` is linked as one folder, otherwise each child skill is linked) and Codex reads skill symlinks in `$CODEX_HOME/skills` or `~/.codex/skills` (child skills only). The hub names the cause.
- Antigravity reads skill symlinks in `~/.gemini/config/skills`. A plugin is installed with `agy plugin install` when the `agy` command is available, and a same-name copy this plugin did not install is removed with `agy plugin uninstall` first.
- Cursor reads skill symlinks in `~/.cursor/skills`. A plugin is copied to `~/.cursor/plugins/local/<name>` because Cursor does not follow a plugin symlink that leaves that folder; the new copy is written beside the old one and swapped in.

For an item the team catalog installed, a file, link or folder at one of those destinations that this plugin did not install is removed (never when its folder is reached through a link), and the team copy takes its place. No backup is kept: not of that copy, not of a personal skill after you added it to a team plugin. If the removal fails, the copy stays and the hub reports it. A team plugin copy whose files differ from the version the sync installed (an edited, added or deleted file, a changed executable bit, a link or a secret file) is never replaced or removed by a sync, whatever version the server has; file-manager files such as `.DS_Store`, and compiled Python files, do not count as a change. When a sync writes such a copy again, those files are removed. A copy that already equals the new server version is recorded as that version without a write, and the hub snapshot reports a copy with changes as `local: "changed"`. For an entry you put in `~/.agent-memory` yourself, such a destination is left in place. An Antigravity install name already used by another catalog plugin stays with that plugin. The team catalog holds plugins only; a team skill item installed by an earlier version is removed on the next sync. Removing a skill, or a plugin of your own, from `~/.agent-memory` removes only the symlink, Cursor copy, or Antigravity plugin this catalog installed. A team plugin is removed with **Uninstall**: when you only delete its folder, the tools keep their copy and the next sync installs the folder again. While you are logged in, the same startup, login, hub-open, and pre-scan pass syncs the team catalog into `~/.agent-memory` (only the plugins you installed) before that publish. While the daemon runs and you are logged in, the plugin also asks for the team catalog list about every 10 minutes, and runs the same pass when the list changed for the plugins you installed. When a pass cannot read the list, or cannot download, accept or write a package, or a tool command for a team plugin fails, a later check runs it again; the wait doubles for each such pass in a row, up to 16 times. The local-inventory report includes `cursor`. A Paseo turn that reads a local `SKILL.md` or calls the `Skill` tool sends a usage event through `agent.turn.after`. A CLI or IDE session outside Paseo has no file-read hook here, so it does not send usage unless it calls `/api/v1/skill/usage/record`.

## Copy a skill from a teammate

Manage skills > Plugin also lists **Skills of teammates**: the personal skills of the active members of your teams, one row per name, with a choice when people hold different versions. **Copy now** (or **Copy when <name>'s machine is on**) in the dialog asks the owner's machine for the skill. Nobody has to publish it, and the owner is not asked. The skill arrives at once when that machine is connected, and when it next connects otherwise. The dialog warns that a skill can hold scripts that no admin has checked.

- The owner's plugin reads the folder with the publish file rules: secret file names, links, `.git` and `node_modules` are left out, as are `.git-credentials` and `.pgpass`. It refuses the whole skill when a text file holds a private key block or a full-length token (`sk-`, `ghp_`, `github_pat_`, `glpat-`, `xox?-`, `AKIA`, `AIza`, a JWT), or when a file is over the publish limits. The skill is sent as it is now, even if it changed after the request; when its `SKILL.md` differs from the one chosen, the arrival notice says so.
- The requester's plugin installs it into `~/.agent-memory/skills/<name>`, which links it into Claude Code, Codex, Antigravity and Cursor. A skill of that name anywhere a tool reads it is never changed without a press: the Inbox offers **Replace** or **Keep mine**. Replace moves the old folders to `<plugin data>/skill-backups/<name>-<time>/` and links a tool folder entry to the new skill. It refuses a folder reached through a link.
- Notices are in the Inbox of the Skill Hub. The sidebar row shows the number of arrivals you have not seen plus the copies that need a choice. A Paseo with composer pill items also shows a pill above the composer until you open the Inbox. Nothing is added to a session.
- Core drives both sides with a `skill-copies` frame on the device channel. On that frame and on each channel open the plugin lists its copies and does the open work, so a restart or a lost frame needs nothing from the user. An install is recorded in `<plugin data>/skill-copies.json` before the folder is moved in, so a crash or a second plugin process does not install twice.
- A server without skill copy shows none of this. The plugin asks again when the channel next opens.

## Suggestions for a personal skill

When the server suggests a change of the `SKILL.md` of one of your synced skills, the Inbox of the Skill Hub shows a card, and the row of the skill under Manage skills has a mark. The suggestion shows the change (this needs `git` on the daemon search path), the reason and the sessions behind it. The system does not try the change first.

- **Approve** writes the suggested text into each folder of this machine (Claude Code, Codex and so on) that is still as the last sync left it. The plugin keeps a backup in `<plugin data>/skill-backups/` first, and replaces only `SKILL.md`, by one rename. It writes nothing into a folder that changed, is a link, is missing or is read-only, and nothing at all when the sync would refuse the new text (too large, or it looks like it holds a key or a password). The folder is then synced, and the server takes it as the new version.
- **Go back to the previous version** puts the folder back from the backup, while the folder is still as the approval left it. It is not offered for a folder where a file was edited during the approval, so that the edit is not lost.
- **Reject** needs a reason.
- A team admin can read the suggestions of another person under Manage skills, but only the owner decides.
- A server without suggestions shows none of this.

## Send a change to a team plugin

A team plugin copy that you or an agent edited in `~/.agent-memory/plugins/<plugin>/` shows on its card in Skill Hub as changed on this machine. **Review and send** opens a git-style view of the changes (files grouped by skill, added/modified/deleted, line numbers) against the version the copy started from, and sends them as a change request that a team admin approves. While the request waits, **Update request** replaces it with the current files (Core withdraws the older one), and **Withdraw** cancels it. **Discard my changes** saves your copy and then puts the server version back; it refuses when the folder changed after you looked at it (see [The saved copy](#the-saved-copy)). The diff needs `git` on the daemon search path; without it the view says so, and sending still works.

Agents can do the same with the tool `send_team_plugin_change` (`plugin`, `note`), offered to every interactive Paseo agent. It was checked with Claude Code (the agent sees it as `mcp__paseo__send_team_plugin_change`). It could not be checked with Codex yet, so use the Skill Hub button there until it is.

### When the server has a newer version

When you edited a team plugin and a newer version came out, sync does not overwrite your changes. It merges version N into your folder when it can do that with no decision from you (see [The app merges by itself](#the-app-merges-by-itself)), and else your files stay as they are. Your tools run version N in both cases: while a folder has changes, they run the team version that the app keeps in `~/.agent-memory/team-versions`. The card names version N, says that your tools run it already (or, when the app could not download it, that the app did not update by itself and which version the tools run), and lists the files of your copy that differ from the version it started from (the first 5, then how many more; no names when the server no longer keeps that version). **See the differences** opens your copy against version N; each file is labelled `mine` (only you changed it), `server` (only the new version changed it) or `both`. **Drop my changes, take version N** on the card puts version N in your folder, and the same is done by **Use version N, drop my changes** in that view, which also offers **Merge**. Both save your copy first, and both refuse when the folder changed after you looked, when the server moved on from the version they name, or when the folder holds a file that a request cannot carry (the card names those files). When version N removes skills, your copy still has them: the card, the plugin's detail and the Inbox name them.

**Merge** works like `git merge` with three sides: the version your copy started from, your copy, and version N. A file that only one side changed merges on its own. For a file both sides changed, git merges the lines that do not overlap; each overlap is a conflict that shows the base text, your text, the text of version N and an editable result that starts as both texts. **Take mine**, **Take version N** and **Take both** fill the result; you can also edit it. Each conflict needs one of these. You can select every file of the merge to see the lines that change in your copy; a file that keeps your copy says so. A binary file, and a file that one side deleted and the other changed, are conflicts of the whole file: you take one side. When the server no longer keeps the version your copy started from, a file both sides changed is merged against an empty base, so it is one conflict with both texts. When each conflict has an answer, **View result** shows what the merge changes in your copy and writes nothing; **Back to editing** returns with your answers. **Accept merge** writes the result and bases the copy on version N, so it shows as changed on this machine and you can send it again. **Cancel, keep my copy** changes nothing. View result and Accept refuse when the folder changed after you looked, when a newer version came out meanwhile, when a conflict has no answer, or when the result has no valid plugin manifest. The compare and the merge need `git` on the daemon search path.

### The app merges by itself

After a sync, the app merges version N into your edited folder when all of these are true:

- Nothing in the plugin folder changed for 10 minutes. The tools do not wait for this: they run version N at once.
- The two changes do not overlap. A file that only one side changed is taken from that side, and changes at other places of one text file are joined with `git`.

The merge is the same as **Merge** in the compare view. Your edit stays open, your folder is then based on version N, and you can send it. A request that you sent before the merge cannot be approved any more; the card offers **Review and send** again. The card says that your changes were merged and where the old folder is, until the next version.

When the server no longer keeps the version your copy started from, the app writes nothing, because it cannot tell which side changed what. The card then gives no reason: it only says that your folder holds your changes on the older version. The app also writes nothing, and the card says why, when both sides changed the same place, when one side deleted a file that the other changed, when both changed a binary file, when the folder holds a file that a request cannot carry (the card names it), when `git` is missing, or when the result would not be a plugin or would be too large to send. No file of the plugin ever gets conflict marks. A failure that can go away (the server did not answer, the folder could not be written, the folder changed during the merge) is tried again.

Before the merge, the app saves your folder as the buttons do (see [The saved copy](#the-saved-copy)). A file that you save while the folder is being replaced is not lost: it stays in the folder, or in the saved copy.

Limits:

- When the app or the machine stops in the few milliseconds in which the old folder and the new one change places, the sync installs version N. Your edit is then not in the folder, only in the saved copy.
- An editor that keeps a file open for more than 10 minutes with no save can write its old text over the merged file. The saved copy and **See the differences** show what version N had.
- A terminal whose working folder is the plugin folder must enter it again after a merge.
- A hidden folder `.tmp-…` can stay next to your plugin when a file could not be moved back, or when the old folder could not be moved to the saved copies. The app does not read it as a plugin and does not delete it.

The same card for a request that version N made stale (the server version came out after you sent it) says when you sent it, that no admin can approve it any more, and in which files your changes still are. When such a request is left on a copy with no change (after you took version N), the card says the same with **View changes** and **Withdraw**. When your changes are on version N already (after a merge) and the old request still waits, the card says that the request cannot be approved, with **Review and send** to replace it, **View changes** and **Withdraw**. **History** on a card lists the kept versions of the plugin and the files each version changed.

### The saved copy

The merge that the app runs by itself, and every button that puts the server version back (**Drop my changes, take version N** on the card, **Use version N, drop my changes** in the compare view, and **Discard my changes**), first copies the plugin folder to `<plugin data>/skill-backups/<name>-<time>/team-plugin/<name>` and reads that copy back; when it cannot, nothing is replaced. When the folder was replaced, the old folder itself takes the place of that copy, so a program that still has one of its files open writes into the copy. The card shows the folder while that version is the newest one. The 3 newest entries of each plugin are kept. When a replace fails after the save and your files are not proved to be in the plugin folder, the copy stays and the message names it; an edit that could not be put back is moved to `team-plugin-edited/` in the same folder, and the folder of a merge that had to be taken back is kept in `team-plugin-merged/`.

## Plane task sessions

A Paseo pane that is linked to a Plane work item (`metadata.plane`, written by the Plane plugin) is reported to Agent-Memory as a task session. The first turn after the link sends the task (Plane host and workspace, work item key, title, URL) and binds the pane to it once. After that every change sends the session state:

- `active` at a turn start, `idle` at a turn end, and `completed` when the pane is archived. Closing the Paseo runtime (daemon stop, idle release) is not an archive: a pane that is closed during a turn goes `idle`, and an archived pane that is opened again becomes `active` again.
- The harness (`Claude Code`, `Codex`, `Cursor`, `Antigravity`, `omp`, or the provider id), the repository as `owner/name` from the git remote (no host, user or `.git`), the number of turns since the link, and the start and end times.

No task session is sent for a pane without a Plane link, for a background agent, or while you are not signed in. Agent-Memory chooses the team from the Plane workspace. When it has no team for that workspace, it refuses the task, the plugin logs one line with the refusal code and the workspace, and no more of that task session is sent until the next session start. A server that has no task session routes yet is tried again every minute. The plugin keeps what it still has to send in `task-sessions.json` in its data folder (no key in it, mode 0600), and removes a finished or refused record after a week or a month, only when Paseo no longer has that pane.

## The agent-memory MCP

The Panel serves a read-only MCP server at `<panel>/api/v1/mcp`. While you are logged in, the plugin
adds it to every agent that Paseo opens, except Pi and Antigravity (below), under the name `agent-memory`.
It lets the agent ask who you are in Agent-Memory, how Agent-Memory works, and questions about the
wikis and code graphs of your teams. It shows nothing that the Panel hides from you.

- **Providers.** Every provider gets the entry from the plugin each time an agent opens. An SLP seat
  (`slp-<family>-<role>`) counts as the harness of its family, here and in the recorder, the recall and the accounts. `pi` and its seats get none: Paseo refuses to open a Pi agent that has an MCP entry when
  that Pi has no MCP support. Antigravity gets it in another way (below).
- **Antigravity.** The Paseo `antigravity` provider ignores MCP servers that a plugin injects when an
  agent opens, and `agy` takes MCP servers only from its own config files. So the open hook skips
  `antigravity`. Instead, when it sets up `agy` for a new key, it writes the `agent-memory`
  server (`serverUrl` plus the two headers, the layout of `agy mcp add --header ... agent-memory <url>`)
  into `~/.gemini/config/mcp_config.json`, after a backup, and keeps every other entry and key.
  - This entry applies to every `agy` launch, also outside Paseo, like the Claude Code and Codex entries.
  - The plugin's MCP switch below does not control it.
  - The file holds the key. A file that was open to the group or others is changed to mode 0600.
  - At log out the plugin removes exactly that entry, when it still holds the key. An entry you changed
    is kept and shown on the screen. A file that the plugin created is deleted only when nothing else is
    left in it; a file that existed before always stays. A failed MCP removal does not stop the removal of
    the URL file and the hook; the screen then reports the failure.
  - An `agent-memory` entry that points at another host or path is yours: the plugin leaves it alone and
    the tool shows as partly set up. When the plugin updates its own entry, it keeps other headers, other
    fields and `disabled: true`.
- **Switch.** Settings > Plugins > Agent-Memory > Account shows "Turn on the agent-memory MCP". It is
  on until you save a different value. A change applies the next time an agent opens, so reopen the
  agent after you change it. If the saved setting is not valid, the MCP is off, the switch shows Off,
  and a Reset action restores the default.
- **No entry without a valid login.** When you are logged out, the key has expired, or the saved
  address no longer matches the address you logged in to (the screen shows "server changed"), agents
  open without the MCP. The hook reads local files only, so a Panel that is down does not stop the hook.
  The harness itself connects to the Panel; OpenCode reports an error when an MCP server does not answer.
- **Key.** The plugin sends the key as the `x-tdai-user-key` header. Paseo keeps the entry in memory
  for the launch and does not save it in the agent record. The Claude SDK passes the MCP config inline
  to the Claude process, so the key is visible in that process's arguments on your own machine while
  the agent runs. omp never receives it. Every other harness that gets the entry holds the key too.
- **Name.** Do not save your own MCP server named `agent-memory` in an agent. The names would collide
  and the agent would not open.

## Out of scope

- Injecting instructions, or env for any provider other than `antigravity`, into agents at open time.
- Adding the MCP to agents that you start outside Paseo.
- Command Center items, gallery publication, and a language picker. The `agent-memory` sidebar item opens the Skill Hub.
- Any change to the Paseo fork or to Agent-Memory.

## Develop

```bash
npm install
npm run typecheck
npm test            # unit tests with an in-process fake server
npm run test:e2e    # opt-in, needs the local Agent-Memory stack (see below)
```

The e2e test is skipped unless `PAM_E2E=1`. It also needs `PAM_E2E_PANEL`,
`PAM_E2E_CORE`, `PAM_E2E_SSO` and `PAM_E2E_ADMIN_KEY`. Status: it passes against the local stack of the Agent-Memory repo (fake SSO, Core, Panel and Proxy).
in every normal run.

`tests/e2e/team-plugin-change.e2e.test.ts` runs a team plugin change on two machines (edit, send, approve, update, conflict, merge) against a throwaway Core on its own port. Run it with `PAM_E2E=1 PAM_E2E_CORE_DIR=<MemoryCore folder of Agent-Memory master, dependencies installed> npx vitest run tests/e2e/team-plugin-change.e2e.test.ts`.

`tests/e2e/skill-copy.e2e.test.ts` copies skills between two users, with a third user outside the team, against a throwaway Core and Panel: owner online, owner offline, name taken, and a Core restart. Run it with `PAM_E2E_CORE_DIR=<MemoryCore folder, dependencies installed> npx vitest run tests/e2e/skill-copy.e2e.test.ts` (`PAM_E2E_PANEL_DIR` defaults to the `MemoryPanel` folder beside it).

## Install into a local daemon (isolated, never your live `~/.paseo`)

```bash
export PAM_HOME=/tmp/pam-paseo-home && mkdir -p "$PAM_HOME"
paseo daemon config set daemon.listen 127.0.0.1:16767 --home "$PAM_HOME"
paseo daemon config set pluginsEnabled true --home "$PAM_HOME"
PASEO_HOME="$PAM_HOME" paseo daemon run --home "$PAM_HOME" > /tmp/pam-daemon.log 2>&1 &
paseo --host 127.0.0.1:16767 plugin install "$(pwd)"
paseo --host 127.0.0.1:16767 plugin ls paseo-agent-memory      # running
paseo --host 127.0.0.1:16767 plugin logs paseo-agent-memory    # "data dir: /tmp/pam-paseo-home/..."
```

If the logged data dir is under `~/.paseo`, stop and remove the plugin. Edit loop:
`npm run typecheck && paseo --host 127.0.0.1:16767 plugin reload paseo-agent-memory`.
Stop: `paseo --host 127.0.0.1:16767 plugin remove paseo-agent-memory`, kill the
daemon, `rm -rf /tmp/pam-paseo-home /tmp/pam-daemon.log`.
To use the UI, connect the Paseo app to host `127.0.0.1:16767`.
