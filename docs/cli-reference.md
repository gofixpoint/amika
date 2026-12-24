# CLI Reference

Reference for `amika` commands, flags, and environment variables.

`rig` and `sandbox` are aliases for the same command group.

## Global flags

Most commands accept `--output` (short `-o`) to control how they print their result. This lets you read output at a terminal and pipe the same command into a script or `jq` without reformatting.

Two commands do **not** produce JSON because they delegate to a system shell utility that streams its own output: `amika sandbox ssh` (runs `ssh`) rejects `--output` with an error, and `amika scp` (a thin wrapper around `scp`) rejects the unambiguous long form `--output`/`--output=VALUE` but forwards `scp`'s own short `-o` option (used for `ssh_config` overrides) to the system `scp`. For `sandbox ssh` the rejection applies to a flag written **before** the subcommand; anything after it is forwarded to `ssh`, where `-o` is ssh's own `ssh_config` option.

| Value         | Description                                    |
| ------------- | ---------------------------------------------- |
| `text`        | Human-readable text (the default)              |
| `json`        | Compact, single-line JSON, ideal for piping    |
| `json-pretty` | Indented, multi-line JSON for reading          |

```bash
# Default human-readable table
amika sandbox list

# Compact JSON for a script or jq
amika sandbox list --remote -o json | jq '.[].name'

# Indented JSON for reading
amika snapshot list -o json-pretty
```

Most list commands emit a JSON array (empty as `[]`, never `null`); `snapshot list` is the exception and emits a `{ "items": [...] }` envelope to match the API's `ListSandboxSnapshotsResponse`. Mutating commands emit a JSON result object or a per-item result array. Because JSON output cannot be interrupted by an interactive prompt, in JSON mode the CLI never prompts: destructive commands require their confirmation flag (`--force` for deletes, `--no-interactive` for `snapshot create`), and commands that would open a shell or editor (`sandbox connect`, `sandbox open`, interactive `sandbox ssh`, `sandbox create --connect`, `auth login` without `--api-key-file`) refuse `-o json`. Human-readable progress and any subprocess output go to stderr so stdout carries only the JSON value.

```bash
# Create a sandbox and capture its name for a script
name=$(amika sandbox create --remote --no-git -o json | jq -r .name)

# Delete several sandboxes and inspect per-item results
amika sandbox delete a b c --remote --force -o json | jq '.[] | select(.status=="error")'
```

Commands honoring `--output`: the read commands `sandbox list`, `snapshot list`, `service list`, `auth status`, and `secret <provider> list`, plus `sandbox create`, `sandbox start`, `sandbox stop`, `sandbox delete`, `sandbox agent-send`, `snapshot create`, `snapshot delete`, `secret <provider> push`/`delete`, `secret ssh-keygen`, `secret ssh-key create`/`push`/`list`/`delete`, `host list`/`get`/`delete`, `job create`/`list`/`get`/`update`/`pause`/`resume`/`delete`/`run`, `job runs list`/`get`/`cancel`, `auth login --api-key-file`, `auth logout`, `auth api-key create`, and `skill install`. Commands that open a shell or editor (`sandbox connect`, `sandbox open`) or display a masked credential table and prompt for confirmation (`secret extract`, `secret push`) reject `-o json`/`json-pretty` since they produce no JSON result. `sandbox ssh` and `scp` do not accept `--output` at all (see above).

## `amika send`

Send a message to a coding agent and retain the conversation as a chat. Name
an existing rig with `--rig`, continue a chat with `--session-id`, or omit both
to create a rig. When creating a rig, repository and branch selection work
like `rig create`: the current Git repository is detected unless `--git` or
`--no-git` overrides it.

```bash
amika send "Fix the tests" --rig my-rig
amika send "Now update the README" --session-id <session-id>
amika send "Summarize the code" --rig my-rig --output json
amika send "Fix the tests" --rig name=my-rig
```

`--rig` takes a [rig reference](#naming-a-rig): a name or id, or
`name=<name>` / `id=<id>` to match one field.

`--model` chooses the model the agent runs and `--effort` how hard it thinks.
Each applies from this message on, and the chat keeps it for later messages,
so pass it once rather than on every send. Leave a flag out to inherit: a
continued chat keeps its current setting, and a new chat starts on the
organization's default, else the server's default model (`opus` for Claude,
`gpt-5.6-terra` for Codex) and the agent's own default effort.

```bash
amika send "Plan the migration" --agent claude --model fable --effort max
amika send "Now write it" --agent claude --session-id <session-id> --model sonnet
amika send "Review the diff" --agent codex --model gpt-5.6-sol --effort high
```

| Flag               | Claude                                  | Codex                                                                |
| ------------------ | --------------------------------------- | -------------------------------------------------------------------- |
| `--model <name>`   | `fable`, `opus`, `sonnet`, `haiku`      | `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`, `gpt-5.2` |
| `--effort <level>` | `low`, `medium`, `high`, `xhigh`, `max` | `low`, `medium`, `high`, `xhigh`                                     |

The server owns these lists and checks each value against the agent, so asking
Codex for `opus` fails with a validation error naming the problem. The CLI
does not check them itself, which lets a model added on the server work
without a CLI upgrade; the model list above may lag the server's.

Replies stream to a terminal by default; piped output and JSON are buffered.
Use `--stream` or `--stream=false` to choose text behavior. Text metadata goes
to stderr. JSON matches the agent-sessions API response, including `session_id`,
`sandbox_id`, `agent`, `response`, `is_error`, `is_new_session`,
`created_sandbox`, and optional `usage`. An agent failure still emits its
response, then exits unsuccessfully.

## `amika sandbox`

Manage persistent rigs backed by the Amika control plane.

### Naming a rig

Rig names are chosen by people and ids by the control plane, so one value can
in principle be one rig's id and another rig's name. Every command that acts
on an existing rig therefore takes a rig reference that can say which field
it means:

| Reference     | Matches                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------- |
| `my-rig`      | The rig whose name or id is `my-rig`. Refused when it is one rig's id and another rig's name |
| `name=my-rig` | The rig named `my-rig`                                                                   |
| `id=<id>`     | The rig with this id                                                                     |
| `_self`       | The rig the command runs in, read from `AMIKA_RIG_NAME` (or the older `AMIKA_SANDBOX_NAME`) |

A plain value is all you need day to day. Reach for `name=` or `id=` in
scripts, or when the CLI reports that a reference is ambiguous; the error
names both spellings. Only the text before the first `=` is checked, and only
`ref`, `name`, and `id` count as prefixes, so `ref=my-rig` is the same as
`my-rig`.

References work for the positional `<rig>` of `get`, `start`, `stop`,
`delete`, `connect`, `ssh`, `open`, and `agent-send`, for the `--rig` flag of
`send`, `service create`, `service delete`, `service list`, `snapshot create`,
and `snapshot list`, and for the rig in an [`amika scp`](#amika-scp) operand.
`ssh`, `open`, `connect`, and `scp` look the rig up first and connect through
its `<name>.<id>.<environment>.amika` SSH alias, so a `name=` or `id=` prefix
never reaches `ssh` or `scp` itself.

```bash
amika rig get name=my-rig
amika rig delete id=9f3c8b21-0000-4000-8000-000000000000
amika rig ssh id=9f3c8b21-0000-4000-8000-000000000000 uptime
```

### Global sandbox flags

These persistent flags apply to all `sandbox` subcommands (`create`, `list`, `connect`, `stop`, `start`, `delete`, `ssh`, `open`, `agent-send`). For `ssh` they must be written before the subcommand, since everything after it is forwarded to `ssh`:

| Flag       | Default | Description                                            |
| ---------- | ------- | ------------------------------------------------------ |
| `--remote` | `true`  | Operate on remote rigs. Rigs are always remote, so the flag is accepted as a no-op and exists only so existing scripts keep working |

Every `sandbox` subcommand talks to the Amika API and requires you to be logged in (`amika auth login`) or to have `AMIKA_API_KEY` set. The former `--local` flag, which ran rigs as Docker containers on your own machine, has been removed; passing it now reports that removal.

### `amika sandbox create`

Create a new rig.

```
amika sandbox create [<name>] [flags]
```

`<name>` names the sandbox. If omitted, a random `{color}-{city}` name is generated (e.g. `teal-tokyo`). The older `--name <name>` flag still works but is no longer shown in help; passing both is an error.

```bash
# Minimal — auto-generates a name, uses the default snapshot
amika sandbox create

# Auto-detect the git repo containing the current working directory
# (this is the default behavior when no --git/--no-git flag is passed)
amika sandbox create dev-sandbox

# Mount git repo at a specific path
amika sandbox create dev-sandbox --git ./src

# Mount a remote git repo by URL (HTTPS or SSH)
amika sandbox create dev-sandbox --git https://github.com/octocat/Hello-World.git

# Skip git auto-detection and create a bare sandbox
amika sandbox create dev-sandbox --no-git

# Use the Docker-in-Docker preset
amika sandbox create docker-box --preset coder-plus-docker

# Pick a size
amika sandbox create dev-sandbox --size m

# Set environment variables
amika sandbox create dev-sandbox --env MY_KEY=my_value

# Create and immediately connect
amika sandbox create dev-sandbox --connect

# Run a setup script on container start
amika sandbox create dev-sandbox --setup-script ./install-deps.sh

# Clone a specific git branch
amika sandbox create dev-sandbox --branch develop

# Create a new branch from your current branch
amika sandbox create --new-branch feature-x

# Create a new branch starting from a specific existing branch
amika sandbox create --branch main --new-branch bugfix-1

# Inject remote secrets
amika sandbox create dev-sandbox \
  --secret env:ANTHROPIC_API_KEY=my-claude-key

# Fork from a captured snapshot
amika sandbox create dev-sandbox --snapshot amika-mono-base

# Run it on one of your organization's own hosts, at one of that host's sizes
amika sandbox create dev-sandbox --host alpha.lan --size small

# Run it at a provider: in your organization's default account there, or on Amika Cloud
amika sandbox create dev-sandbox --provider instabox

# Run it in one of your organization's own provider accounts
amika sandbox create dev-sandbox --provider instabox --cloud-account prod
amika sandbox create dev-sandbox --cloud-account id=cacc_123
```

#### Flags

| Flag                    | Default              | Description                                                                                                                          |
| ----------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `--preset <name>`       |                      | Use a preset environment, e.g. `coder` or `coder-plus-docker`. See [presets.md](presets.md)                                          |
| `--size <size>`         | `m`                  | Rig size, e.g. `m` or `a1.medium`. The API validates it and lists what your provider offers. With `--host`, one of that host's own sizes instead, defaulting to 4 vCPU / 8 GiB / 20 GiB rather than `m` |
| `--host <hostname\|id>` |                      | Run the rig on one of your organization's own hosts rather than on Amika Cloud. See [`amika host`](#amika-host). With `--snapshot`, boots one of that host's own snapshots; a snapshot taken anywhere else is refused. The create fails if the control plane did not put the rig on that host |
| `--provider <name>`     |                      | Sandbox provider to run the rig at, e.g. `instabox`. The rig goes to your organization's default account there (see [`amika cloud-account`](#amika-cloud-account)), or to Amika Cloud when there is none. Unset, the server's default provider, or the `--cloud-account`'s. Cannot be combined with `--host` |
| `--cloud-account <account>` |                 | Run the rig in one of your organization's own provider accounts: a name or id, or `name=<name>` / `id=<id>` to match one field. `amika` names Amika Cloud. With no `--provider`, the provider comes from the account. Cannot be combined with `--host`. The create fails if the control plane did not put the rig in that account |
| `--runtime <name>`      |                      | With `--host`, the host runtime to run the rig on: `smol`, `lume`, or `bare_metal`. Unset, the preset's default runtime; on a host whose only runtime is `bare_metal`, that one. `bare_metal` makes the rig the host machine itself, and takes only a name: no repo, preset, size, snapshot, secrets, or setup script. A repo detected from the working directory is dropped for it |
| `--git <path\|url>`     |                      | Mount the git repo at `path` or cloned from a URL (HTTPS, SSH) to `workspace/{repo}` in the rig's home (`/home/amika/workspace/{repo}` on Amika's images). If omitted, auto-detects the repo containing the current working directory |
| `--no-git`              | `false`              | Skip git auto-detection; create a sandbox without mounting any repo                                                                  |
| `--env <KEY=VALUE>`     |                      | Set environment variable. Repeatable                                                                                                 |
| `--connect`             | `false`              | Connect to the rig shell immediately after creation                                                                                  |
| `--setup-script <path>` |                      | Upload a local script to run as `/usr/local/etc/amikad/setup/setup.sh`. See [sandbox-configuration.md](sandbox-configuration.md)     |
| `--no-setup`            | `false`              | Skip the setup script (uses a no-op script instead)                                                                                  |
| `--branch <name>`       |                      | Check out this branch, or create it if it doesn't exist. Requires a git repo (auto-detected or via `--git`)                          |
| `--new-branch <name>`  |                      | Create a new branch (errors if it already exists). Starts from `--branch` if set, otherwise from the base branch. Requires a git repo (auto-detected or via `--git`)  |
| `--secret <spec>`       |                      | Inject a remote secret (`env:FOO=SECRET_NAME` or `env:SECRET_NAME`). Repeatable. See [secrets.md](secrets.md)                        |
| `--snapshot <slug>`     |                      | Fork the new sandbox from a captured snapshot slug (capture with `amika snapshot create`)                                            |
| `--github-auth-mode <mode>` |                  | GitHub auth mode for the rig runtime: `pat`, `app_token`, or `app-token`. Unset uses the server default                          |
| `--agent-credential <KIND=NAME>` |             | Pin an agent credential by name (e.g. `claude=personal-oauth`). Repeatable per kind                                                  |
| `--agent-credential-type <KIND=TYPE>` |        | Pin an agent credential by type (`oauth` or `api-key`). Repeatable per kind                                                          |
| `--no-agent-credential <KIND>` |               | Skip injecting any credential of this kind (e.g. `--no-agent-credential codex`). Repeatable                                          |

### `amika sandbox list`

List all tracked sandboxes.
See [Rig lifecycle and status](rig-lifecycle.md) for the `status` and
`setup_status` values returned by the API and JSON output.

```bash
amika sandbox list
```

Output columns: `NAME`, `STATE`, `REPO`, `BRANCH`, `CREATOR`.

Pass `-l`/`--long` for the full set, which adds `ID`, `PROVIDER`, `RUNTIME`, `BASE_SNAPSHOT`, `PORTS`, and `CREATED`:

```bash
amika sandbox list --long
```

Column selection applies only to `--output text`. `-o json` and `-o json-pretty` always emit every field.

The `REPO` column shows the repository name parsed from the sandbox's `repo_url`.

The `CREATOR` column shows the human who created the sandbox (name, falling back to email). It is `-` when the server could not resolve a creator (deleted user, API-key principal, or `noop` auth mode).

The `ID` column shows the sandbox id, and `BASE_SNAPSHOT` shows the snapshot it was built from. Either shows `-` when the sandbox has no value for it.

The `PROVIDER` column shows where a cloud rig runs as `<provider>/<account>`: `e2b/amika` for Amika Cloud, or `instabox/prod` for your organization's account `prod`. It is `-` for a rig on one of your organization's own hosts, whose `RUNTIME` column says how it runs there. With `-o json`, every rig carries `cloud_account`: `{"id", "name"}`, or `null` on Amika Cloud.

### `amika sandbox connect`

Open an interactive shell using the same direct WebSocket SSH transport as
`amika rig ssh <rig>`. Use `ssh` when you need SSH options or a remote command;
`connect` is the shell-only form. Both require an SSH identity configured with
`amika secret ssh-keygen`. The `rig create --connect` flag uses this transport
after the rig is ready.

```bash
amika sandbox connect dev-sandbox
```

### `amika sandbox delete`

Delete one or more rigs. Aliases: `rm`, `remove`.

```bash
# Delete a sandbox (prompts for confirmation)
amika sandbox delete dev-sandbox

# Delete multiple sandboxes
amika sandbox delete sandbox-1 sandbox-2

# Delete a rig by id
amika sandbox delete id=9f3c8b21-0000-4000-8000-000000000000

# Skip the confirmation prompt
amika sandbox delete dev-sandbox --force
```

| Flag      | Default | Description              |
| --------- | ------- | ------------------------ |
| `--force` | `false` | Skip confirmation prompt |

### `amika sandbox stop`

Power off one or more rigs without removing their persistent disks. Memory
state is discarded; see [Rig lifecycle and status](rig-lifecycle.md).

```bash
amika sandbox stop dev-sandbox
amika sandbox stop sandbox-1 sandbox-2
```

### `amika sandbox start`

Start (resume) one or more stopped rigs.

```bash
amika sandbox start dev-sandbox
amika sandbox start sandbox-1 sandbox-2
```

### `amika sandbox ssh`

Open an SSH session to a remote sandbox over Amika's direct WebSocket
transport. Remote sandboxes only; requires an SSH identity from
`amika secret ssh-keygen`.

```
amika sandbox ssh [ssh-options] <rig> [command...]
```

Use it like `ssh`: options go before the [rig](#naming-a-rig), an optional
command after it. Every ssh option works, including port forwarding, and `ssh`
defines no flags of its own.

Amika's own flags go **before** `ssh`:

```bash
amika sandbox --remote ssh -N -L 8080:localhost:80 my-sandbox
```

`--help` is the one exception: `amika sandbox ssh --help` prints amika's
help, as does `amika help sandbox ssh`.

```bash
# Interactive shell
amika sandbox ssh my-sandbox

# Run a command instead of opening a shell
amika sandbox ssh my-sandbox uptime

# Forward local port 6789 to port 3010 inside the sandbox, without a shell
amika sandbox ssh -N -L 6789:localhost:3010 my-sandbox

# SOCKS proxy on local port 1080
amika sandbox ssh -N -D 1080 my-sandbox
```

Local (`-L`), dynamic (`-D`), and isolated agent forwarding are supported.
Amika enables agent forwarding by default through an agent containing only
the Amika SSH identity. This lets an SSH client in one sandbox authenticate to
another sandbox without exposing any of your other local keys. Remote (`-R`)
and X11 forwarding are not supported.

`-o` after the subcommand is ssh's ssh_config option, so amika's
`-o`/`--output` is not available there; written before `ssh` it is rejected
(see [Global flags](#global-flags) above).

### `amika sandbox open`

Open a remote rig in an editor or coding agent over Amika's direct
WebSocket SSH transport. Remote sandboxes only; requires a signed-in Amika
account and an SSH identity from `amika secret ssh-keygen`. `amika sandbox code`
is an alias, and `--editor` is an alias for `--app`. `--app` is required:
there is no default app.

The command adds a named SSH connection to Amika's managed config (so editors
such as Codex and Orca that enumerate `Host` entries can find it), then starts or
configures the selected editor:

- `cursor` launches Cursor connected to the sandbox.
- `vscode` launches VS Code connected to the sandbox.
- `claude` registers the sandbox as a Claude Desktop SSH environment (in
  `~/.claude/settings.json`), then opens Claude Desktop; pick `Amika: <name>`
  from the environment dropdown.
- `codex` enables Codex's `remote_connections` feature (in
  `~/.codex/config.toml`), then opens Codex; enable the host under
  Settings > Connections.
- `orca` opens Orca and prints how to connect to the sandbox: under
  Settings > SSH Hosts, find the sandbox's host and click Connect. Orca
  imports the host from `~/.ssh/config`; if it is missing, click Add host and
  enter it under Host or alias. Orca has no command or link that adds a host
  for you.
- `paseo` prints the SSH host to add in Paseo under Hosts > Add host >
  Remote SSH.
- `herdr` runs `herdr machine add <ssh-host> --label <name>`, which connects
  to the sandbox over SSH to prepare a remote Herdr server, then saves it as a
  Herdr machine labeled with the sandbox name. Herdr may prompt during setup.
  If Herdr already has the sandbox, the command says so and does nothing; if
  another machine already uses the label, it names that machine to remove.
  Requires the `herdr` CLI in `PATH`.

Before first use, create and upload an SSH key:

```bash
amika secret ssh-keygen
```

To use an existing key, pass `--import <public-key-file>` instead. `--path` has
no effect with `paseo` or `herdr`. With `orca`, it only changes the folder
the printed instructions suggest adding as a project.

Without `--path`, the editor opens the directory the rig's agents run in, which
the API reports as `agent_cwd`: `/home/amika/workspace/<repo>` on a rig built
from Amika's images. A rig in your organization's own provider account can use
the provider's image, with another home directory and login account, and the
command follows both.

A bare-metal rig (runtime `bare_metal`) logs in as the host's own account
rather than `amika`, so it has no `/home/amika/workspace`. Without `--path`, Cursor and VS
Code connect to it without opening a folder, and Claude Desktop starts in the
account's home directory; `--path` must be absolute for such a rig.

On WSL, `--app cursor` and `--app vscode` expect the editor to be a
Windows application. The command mirrors the managed SSH config, identity,
and host-key pins to the Windows side (`%USERPROFILE%\.ssh\amika.conf`, added
via an `Include` line) with a `ProxyCommand` that re-enters your WSL
distribution through `wsl.exe`, then launches the Windows editor directly
with `--remote ssh-remote+<alias>`. `--app claude` and `--app codex` mirror
the same SSH state, write their settings to the Windows profile
(`%USERPROFILE%\.claude\settings.json` and `%USERPROFILE%\.codex\config.toml`)
instead of the WSL home, and open the Windows app. `--app orca` mirrors the
same SSH state and opens the Windows build of Orca, which imports the host
from `%USERPROFILE%\.ssh\config`. This needs WSL interop (`cmd.exe`,
`wslpath`, `whoami.exe`, `icacls.exe`) and `WSL_DISTRO_NAME` set (any
interactive WSL shell sets it); without them these apps fail instead of
configuring only the WSL side.

If a desktop app is not installed on Windows, the command still finishes the
setup and says it could not launch the app.

```bash
amika sandbox open my-sandbox --app=cursor
amika sandbox open my-sandbox --app=vscode
amika sandbox open my-sandbox --app=claude
amika sandbox open my-sandbox --app=codex
amika sandbox open my-sandbox --app=orca
amika sandbox open my-sandbox --app=paseo
amika sandbox open my-sandbox --app=herdr
amika sandbox code my-sandbox --editor=vscode
```

| Flag              | Default  | Description                                              |
| ----------------- | -------- | -------------------------------------------------------- |
| `--app <name>`    | —        | Required. App or editor to open: `cursor`, `vscode`, `claude`, `codex`, `orca`, `paseo`, or `herdr` |
| `--editor <name>` | —        | Alias for `--app`                                        |
| `--path <path>`   | —        | Override the remote path to open (absolute, or relative to the rig's home directory; must be absolute on a bare-metal rig) |

### `amika sandbox agent-send`

Send a message to a coding agent in an existing rig and keep the conversation
as a durable chat. This is the rig-scoped spelling of
`amika send --rig <rig> [message]`, with the same session handling, streaming,
and JSON response format.

A chat stores the conversation so later sends can continue it. Without
`--session-id` or `--new-session`, this command continues the latest API chat
on the rig, or starts one if none exists. It does not adopt a web or Slack chat.
Text output reports `session_id: <id>` on stderr; JSON output includes
`session_id`. Use `amika sessions list` to find chats and
`amika sessions show <id>` to read a conversation.

```bash
amika rig agent-send my-rig "Add unit tests for the auth module"
echo "Fix the failing tests" | amika rig agent-send my-rig
amika rig agent-send my-rig "Continue the review" --session-id <session-id>
amika rig agent-send my-rig "Review this code" --agent codex --output json
```

| Flag                  | Default                      | Description                                               |
| --------------------- | ---------------------------- | --------------------------------------------------------- |
| `--agent <name>`      | Existing chat or org setting | Coding agent: `claude` or `codex`; falls back to `claude` |
| `--session-id <id>`   | —                            | Continue a durable chat returned by a prior send          |
| `--new-session`       | `false`                      | Start a brand-new chat                                    |
| `--model <name>`      | Chat's, org's, else server's | Model to run from this message on; see `amika send`       |
| `--effort <level>`    | Chat's, org's, else agent's  | Reasoning effort from this message on; see `amika send`   |
| `--stream[=false]`    | On for a terminal            | Stream text output; JSON is always buffered               |

The old `--no-wait` and `--workdir` flags have been removed. Commands wait for
the agent's response and use the rig's configured agent working directory. Session IDs
now identify durable chats returned by `amika send`, rather than the old
rig-local agent sessions.

---

## `amika host`

Inspect and retire your organization's own hosts (bring-your-own-compute). `hosts` is an alias.

Adding a host is not among these commands, and deliberately: a host registers itself from the machine, where its secret already lives. `amika-hostd up` posts the hostname, secret, and sizes to the control plane, and `amika-hostd register-url <url>` records the URL the control plane reaches it on. These commands are the control-plane view of the records that leaves behind.

A rig runs on Amika Cloud unless `amika rig create --host` names one of these hosts. There is no `--host` value that selects Amika Cloud; omit the flag.

```bash
# List the organization's hosts
amika host list            # "hosts" and "ls" are aliases

# Show one host and the sizes it offers, by hostname or id
amika host get alpha.lan

# Delete a host and its stored secret
amika host delete alpha.lan
```

### `amika host list`

Lists `HOSTNAME`, `RUNTIMES`, `TRANSPORT`, `URL`, and `SIZES`. `RUNTIMES` names what the host runs rigs on, comma-separated: `smol` (Linux VMs), `lume` (macOS VMs), and `bare_metal` (one rig that is the machine itself, on its own account). A host whose `amika-hostd` predates runtimes shows `smol`. A host whose only runtime is `bare_metal` offers no sizes, so its `SIZES` cell shows the resources `amika-hostd` detected on it instead, as `<cpus>cpu/<memory>GiB/<disk>GiB` (for example `10cpu/32GiB/926.5GiB`). Read the `-` in `URL` against `TRANSPORT`: a `listen` host is reached at the URL it registered and cannot take rigs until it has one, while a `tunnel` host dials Amika instead, so Amika assigns its address and it has no URL to register. Ids and timestamps are not columns: a host is addressed by hostname wherever these commands take one, and `amika host get` or `-o json` has the rest for the host you care about.

### `amika host get <hostname-or-id>`

Shows one host's details, its `Transport` (a `tunnel` host shows no URL, because Amika assigns its address and there is none to register), and its runtimes and presets, with the sizes of each runtime. Those size names, not the cloud size vocabulary, are what `rig create --host ... --size ...` accepts. A host with the `bare_metal` runtime also shows the `SSH user` its rig logs in as and the resources `amika-hostd` detected on it: `CPUs`, `Memory`, `Disk`, and `OS/Arch`. With `-o json` these are in `capabilities.runtimes.bare_metal`: `ssh_user`, `os`, `arch`, and `resources` (`{vcpus, memory_gib, disk_gib}`).

### `amika host delete <hostname-or-id> [...]`

Deletes each host and its stored secret. `rm` and `remove` are aliases. A host that still has rigs on it is refused; delete those rigs first. The machine itself is untouched, so stop its daemon with `amika-hostd down` or it will register itself again on the next `amika-hostd up`.

| Flag            | Default | Description              |
| --------------- | ------- | ------------------------ |
| `-f`, `--force` | `false` | Skip confirmation prompt |

---

## `amika cloud-account`

By default a cloud rig runs in a provider account that Amika owns and pays for. Connect your organization's own account at a sandbox provider, such as InstaBox, and its rigs run on your provider quota and bill instead (bring your own cloud). `cloud-accounts` is an alias. Cloud accounts are in beta: where they are not enabled, these commands fail with HTTP 404.

A provider can have one connected account for now, and one default account. A rig create that names the provider and no account lands in the default one, or on Amika Cloud when there is none; `amika rig create --cloud-account <account>` names one. The account name `amika` always means Amika Cloud. An `<account>` is the account's name or id, or `name=<name>` / `id=<id>` to match one field. Names are unique per provider, so `--provider` narrows a name that two providers share.

Amika stores the account's API key and never returns it. The key is never a plain flag value, which would land in shell history: pass `--api-key-file <path>` (`-` reads stdin) or `--api-key-env <var>`. Amika does not test the key when you connect it.

```bash
# Connect an account and make it the default for new InstaBox rigs
amika cloud-account create --provider instabox --name prod --api-key-file ./instabox-key --default
vault kv get -field=key secret/instabox | amika cloud-account create --provider instabox --name prod --api-key-file -

# Run rigs in it
amika rig create dev --provider instabox
amika rig create dev --cloud-account prod

# Inspect, change, and disconnect
amika cloud-account list
amika cloud-account get prod --provider instabox
amika cloud-account update prod --api-key-env INSTABOX_API_KEY
amika cloud-account unset-default prod
amika cloud-account delete prod
```

### `amika cloud-account create`

Connects an account. `--provider`, `--name`, and one of `--api-key-file` or `--api-key-env` are required. The name is 1 to 63 lowercase letters, digits, and `-`, starting with a letter or digit. The API refuses a second account for a provider (`cloud_account_exists`) and a name already in use there (`cloud_account_name_taken`).

| Flag                    | Default | Description                                               |
| ----------------------- | ------- | --------------------------------------------------------- |
| `--provider <name>`     |         | Sandbox provider of the account, e.g. `instabox`          |
| `--name <name>`         |         | Name of the account; not `amika`                          |
| `--api-key-file <path>` |         | Read the provider API key from this file (`-` for stdin)  |
| `--api-key-env <var>`   |         | Read the provider API key from this environment variable  |
| `--default`             | `false` | Make it the provider's default account for new rigs       |

### `amika cloud-account list`, `amika cloud-account get <account>`

`list` shows `PROVIDER`, `NAME`, `DEFAULT`, `ID`, and `CREATED`; `--provider` filters. `-o json` emits `{"items": [...]}`. `get` shows one account. Neither shows the key.

### `amika cloud-account update <account>`, `set-default`, `unset-default`

`update` changes only what its flags give: `--name`, or a new key from `--api-key-file` or `--api-key-env`. Each rig in the account uses a new key from its next operation; running rigs keep running. `set-default` makes the account its provider's default, replacing the previous one. `unset-default` leaves the provider with no default, so rigs that name only the provider go to Amika Cloud.

### `amika cloud-account delete <account> [...]`

Disconnects each account and deletes its stored key. The account at the provider is untouched. An account that still has rigs or snapshots in it is refused (`cloud_account_in_use`); delete those first. `rm` and `remove` are aliases; `-f`/`--force` skips the confirmation prompt and is required with `-o json`.

---

## `amika job`

Run commands on a rig on a cron schedule, such as a nightly test run or dependency audit, without keeping a machine awake to fire them. `jobs` is an alias. Jobs are in beta: where they are not enabled, these commands fail with HTTP 404.

A job is a cron schedule plus an ordered list of steps. Each time a slot comes due, or `amika job run` starts one, the job gets a job run. The job run executes the steps one at a time on one rig, as Command Runs, and stops at the first step that fails. A `<job>` is a job's name or id, or `name=<name>` / `id=<id>` to match one field.

```bash
# Run the tests on rig "dev" at 02:00 Warsaw time every day
amika job create nightly-tests --schedule "0 2 * * *" --timezone Europe/Warsaw \
  --rig dev --command "make test" --timeout 30m

# Create a job from a full request body, e.g. one that creates a fresh rig per run
amika job create --file job.json

# Start a run now, then follow it
amika job run nightly-tests
amika job runs list --job nightly-tests
amika job runs get <job-run-id>
amika job runs cancel <job-run-id>

# Pause, resume, change, and delete
amika job pause nightly-tests
amika job resume nightly-tests
amika job update nightly-tests --schedule "0 3 * * *"
amika job delete nightly-tests
```

### `amika job create <name>`

Creates a job from flags, with one step per `--command`, all on the rig `--rig` names. The schedule is a 5-field cron expression (minute, hour, day of month, month, day of week) or `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`, and fires must be at least 5 minutes apart. For anything the flags do not cover, such as a new rig for each job run (`rig_create`), pass the API's `CreateJobRequest` body as JSON with `--file` (`-` reads stdin); `amika job create --help` shows an example.

The command sends a fresh `Idempotency-Key` on each run. Pass `--idempotency-key` and reuse it on a retry so that the retry returns the job the first attempt created.

| Flag                         | Default | Description                                                                        |
| ---------------------------- | ------- | ---------------------------------------------------------------------------------- |
| `--schedule <cron>`          |         | Cron schedule (required without `--file`)                                          |
| `--timezone <zone>`          | `UTC`   | IANA time zone the schedule is read in                                             |
| `--rig <rig>`                |         | Rig every step runs on (required without `--file`)                                 |
| `--command <command>`        |         | Shell command of one step; repeat for more steps, run in order                     |
| `--timeout <duration>`       | `1h`    | Maximum run time of each step once it starts                                       |
| `--queue-timeout <duration>` |         | Maximum wait for each step to start                                                |
| `--session <name>`           |         | FIFO lane on the rig the steps run in                                              |
| `--cwd <dir>`                |         | Working directory of each step                                                     |
| `--description <text>`       |         | Description of the job                                                             |
| `--rig-status-on-finish <s>` |         | Rig status once a job run ends: `active`, `stopped`, or `deleted`                  |
| `--overlap-policy <p>`       | `skip`  | `skip` or `allow` a scheduled run while an earlier one is still pending or running |
| `--paused`                   | `false` | Create the job paused                                                              |
| `--file <path>`              |         | Read the whole request body from a JSON file; replaces the flags above             |
| `--idempotency-key <key>`    |         | Key that makes a retry return the job the first attempt created                    |

### `amika job list`, `amika job get <job>`

`list` shows every job (all pages) with its state, schedule, time zone, next run, and step count; `--enabled` or `--paused` filters. `-o json` emits `{"items": [...], "next_cursor": null}`. `get` shows one job and its steps.

### `amika job update <job>`, `pause`, `resume`

`update` changes only the fields whose flags are given: `--name`, `--description` (empty clears it), `--schedule`, `--timezone`, `--rig-status-on-finish` (`none` clears it), and `--overlap-policy`. To replace the steps, pass an `UpdateJobRequest` body with `--file`. `pause` stops the schedule; `resume` restarts it at its next future slot, skipping the slots missed while paused.

### `amika job delete <job> [...]`

Deletes each job and its job runs; the Command Runs they created stay. A job with a pending or running job run is refused: pause it, cancel the run with `amika job runs cancel`, and try again once the run ends. `rm` and `remove` are aliases; `-f`/`--force` skips the confirmation prompt and is required with `-o json`.

### `amika job run <job>`, `amika job runs list`, `amika job runs get <id>`, `amika job runs cancel <id>`

`run` starts a job run now. It ignores the job's overlap policy and does not move its next scheduled run. `runs list` shows job runs newest first, filtered by `--job`, `--status` (`pending`, `running`, `succeeded`, `failed`, `skipped`, `cancelled`), and `--trigger` (`cron`, `manual`), up to `--limit` (default 20). `runs get` shows one job run with its Command Run ids and the error that ended it, if any. `runs cancel` cancels a pending job run at once. For a running one it stops the current step and starts no more; the job run ends `cancelled` once that step stops and the job's rig status on finish is applied, so follow it with `runs get`. It does nothing to a job run that already ended, and it does not pause the job's schedule.

---

## `amika scp`

Copy files between the local machine, sandboxes, and SSH hosts over Amika's direct WebSocket transport, the same one [`sandbox ssh`](#amika-sandbox-ssh) uses. Requires an SSH identity from `amika secret ssh-keygen`.

This is a thin wrapper around the system `scp` binary: every argument is forwarded to `scp` unchanged, so all the usual `scp` flags (`-r`, `-p`, `-C`, `-v`, `-o Option=value`, ...) work. The one exception is the long-form global `--output`/`--output=VALUE`, which is rejected (scp streams its own output and cannot emit JSON); `scp`'s own short `-o` is forwarded normally.

```bash
amika scp <source> ... <target>
```

Rigs are resolved wherever they appear, so a single command can copy between two rigs, or between a rig and an SSH host. `RIG` below is a [rig reference](#naming-a-rig): a name or id, or `name=<name>` / `id=<id>`. Sources and targets may take any of these forms:

| Form                              | Meaning                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------ |
| `PATH`                            | A local path                                                                   |
| `RIG:[PATH]`                      | A path in rig `RIG` (scp-style); a relative `PATH` is under the rig home (`/home/amika`, or the login account's home on a bare-metal rig), an absolute `PATH` is used verbatim |
| `rig://RIG[/PATH]`                | A path in rig `RIG` (URI form); `PATH` is absolute and `~` is the home directory. A `/` in `RIG` must be percent-encoded as `%2F`. The older `sbox://RIG[/PATH]` spelling also works |
| `scp://[user@]host[:port][/path]` | A path on an arbitrary SSH host                                                |

A bare `host:path` **always** names a sandbox; to reach an arbitrary SSH host, use an `scp://` URI.

Each rig resolves to its `<name>.<id>.<environment>.amika` alias, and the connection settings (user, identity file, host-key policy, `ProxyCommand`) all come from the managed `Host *.amika` block in `~/.ssh/amika.conf`. There are therefore no connection options to prepend: the operands are rewritten and the rest of the argv is handed to `scp` untouched. A fresh session is created and the host key re-pinned per dial.

```bash
# Upload a file into the sandbox home
amika scp ./local.txt my-sandbox:local.txt

# Recursively download an absolute directory from the sandbox
amika scp -r my-sandbox:/srv/out ./out

# Rig URI form, relative to the home directory
amika scp ./a.txt rig://my-sandbox/~/a.txt

# Name the rig by id
amika scp ./a.txt id=9f3c8b21-0000-4000-8000-000000000000:a.txt

# Copy from a sandbox to another SSH host
amika scp my-sandbox:/data.csv scp://user@host:22/tmp/data.csv

# Print the resolved scp command instead of running it
amika scp --print ./a.txt my-sandbox:a.txt
```

| Flag       | Default | Description                                            |
| ---------- | ------- | ------------------------------------------------------ |
| `--print`  | `false` | Print the resolved `scp` command instead of running it |

A copy naming no sandbox at all is simply forwarded to the system `scp`.

---

## The managed SSH config

`sandbox ssh`, `sandbox open`, and `scp` all connect by handing system OpenSSH
a hostname such as `my-sandbox.sb_123.app-amika-dev.amika`. Every setting that
connection needs comes from a block Amika generates in `~/.ssh/amika.conf`,
which `~/.ssh/config` pulls in through an `Include` line. The file
is regenerated from Amika's own state whenever a command prepares an SSH
target, so edits to it are lost. `amika auth login` and
`amika secret ssh-keygen` both write it; `auth login` names the files it
touched.

| Option                                         | Value                    | Why                                                                        |
| ---------------------------------------------- | ------------------------ | -------------------------------------------------------------------------- |
| `User`                                         | `amika`                  | The sandbox account; a bare-metal rig overrides it (see below)             |
| `IdentityFile` / `IdentitiesOnly`              | your Amika key           | Offer the key the control plane holds                                      |
| `IdentityAgent` / `ForwardAgent`               | Amika's agent, `yes`     | Forward only the Amika key, never every key in your ordinary agent         |
| `StrictHostKeyChecking` / `UserKnownHostsFile` | `yes`, Amika's file      | Pin each sandbox host key in a dedicated file, so a change fails closed    |
| `ProxyCommand`                                 | `amika plumbing …`     | Carry the session over Amika's WebSocket transport instead of a TCP dial   |
| `ServerAliveInterval` / `ServerAliveCountMax`  | `15`, `3`                | Notice a dead transport instead of hanging                                 |

The `ProxyCommand` also checks the transport on its own. It sends a WebSocket
ping every 15 seconds. It exits with an error when a ping gets no answer in 30
seconds, or when the transport takes no data for 30 seconds. So a dead
connection ends even with `ServerAliveInterval=0`.

A bare-metal rig logs in as the account running `amika-hostd` on
that machine, which the control plane reports with each SSH session. When
`sandbox ssh`, `sandbox open`, `sandbox connect`, or `scp` prepares such a rig,
Amika writes a `Host <alias>` stanza naming that `User` ahead of the wildcard
block. OpenSSH keeps the first `User` it finds, so the rig's own account wins
and every other option still comes from the wildcard block. Prepare a
bare-metal rig with one of those commands before reaching its alias from a
tool that never calls the Amika CLI, or that tool logs in as `amika`.

Amika starts a separate `ssh-agent` at `~/.ssh/amika_agent.sock` and loads
exactly the configured Amika identity into it. The generated host block uses
that socket for both the initial connection and forwarding. Your ordinary
`SSH_AUTH_SOCK` is never forwarded, so its GitHub, production, or personal
keys are not exposed to the sandbox. If the dedicated agent stops, the next
Amika SSH connection, including an editor deep link, starts it again and
reloads the key. The first editor connection after upgrading a config written
by an older Amika version updates the config and asks the client to reconnect
once, so OpenSSH can parse the new forwarding options.

The `ProxyCommand` pins the sandbox's host key every time it runs, so an alias
also works in tools that never call the Amika CLI. An editor's Remote-SSH deep
link, `cursor://vscode-remote/ssh-remote+<alias>/home/amika/workspace`,
connects to a sandbox you have never opened before, as long as
`~/.ssh/amika.conf` is in place and your key is uploaded. Pinning stays strict:
the first connection records the key the control plane reports, and a sandbox
that later presents a different one is refused.

OpenSSH resolves around 90 options per connection, merging across every block
whose pattern matches the hostname and keeping the **first** value it finds for
most of them. Amika puts its `Include` first because Codex only discovers the
managed hosts when the directive precedes every `Host` block:

```
# This `Include` directive must be the first line, or Codex cannot find your Amika SSH
# hosts.
# Connection settings are managed in amika.conf.
Include amika.conf
```

Because the include comes first, blocks below it can add options that
`amika.conf` does not set, but cannot replace scalar options Amika already
supplied. To override one of those options, pass it on the command line, which
outranks every config file:

```bash
amika sandbox ssh -o ServerAliveInterval=60 my-sandbox
```

Three exceptions to keep in mind.

**A few options accumulate rather than resolving to one value**, `IdentityFile`
among them. A wildcard `IdentityFile` of your own is therefore tried
*alongside* Amika's key, not instead of it, so ssh may offer both. `ssh -G
<alias>` lists every identity that will be tried.

**Amika only chooses the position when it first adds the line.** If your config
already contains `Include amika.conf`, Amika leaves the file byte-for-byte
unchanged. Move an existing directive to the beginning yourself if Codex does
not discover the managed hosts.

Under WSL, `sandbox open` mirrors this file (and the key material it names) to
the Windows side so a Windows editor's own OpenSSH can reach the sandbox. The
Windows mirror omits agent forwarding because Windows OpenSSH cannot use the
dedicated Unix socket. Connections made by the Amika CLI inside WSL do use the
isolated agent normally.

## `amika auth`

Authentication and credential commands.

### `amika auth login`

Log in to Amika via a device authorization flow. Opens a browser for you to authorize the CLI.

```bash
amika auth login
```

A successful login also writes [the managed SSH config](#the-managed-ssh-config)
for the control plane you logged in to, so a bare `ssh <alias>` works even if
your public key was uploaded through the web UI instead of by
`amika secret ssh-keygen`. Login prints the two files it touched, since
`~/.ssh/config` governs every SSH connection your machine makes and is often a
symlink into a dotfiles repo.

The block records where your key material lives; it never creates a keypair.
If no key is there yet, login says so and names both ways to fix it:

```
Updated ~/.ssh/amika.conf, included from ~/.ssh/config.
No SSH identity at ~/.ssh/amika_id_ed25519 yet, so `amika sandbox ssh` will not connect until you add one:
  amika secret ssh-keygen                                 # create a new key
  amika secret ssh-keygen --import <path>.pub             # use a key you already have
```

See [auth.md](auth.md) for details on the login flow and session storage.

### `amika auth status`

Show current authentication status.

```bash
amika auth status
```

Prints the logged-in email and organization, or "Not logged in" if no session exists.

### `amika auth logout`

Log out of Amika and remove the saved session.

```bash
amika auth logout
```

### `amika auth api-key create`

Create an Amika API key and write it to a file. An API key lets a machine or a
script authenticate without a browser login, for example a CI job, another
machine's `amika` CLI, or an `amika-hostd` host daemon. The API shows a key's
value only once, so this command writes it to the file named by `--out` and
never includes it in its own output or in `-o json`.

```bash
# Create an organization key for a host daemon, hand it to setup, remove the file
dir=$(mktemp -d)
amika auth api-key create --name build-01-hostd --permission org:access --out "$dir/api-key"
amika-hostd setup --non-interactive --hostname build-01 < "$dir/api-key"
rm -rf "$dir"

# Create a key owned by you and log another machine's CLI in with it
amika auth api-key create --name laptop --scope user --out ./amika-key
amika auth login --api-key-file ./amika-key
```

The file holds the bare key followed by a newline, so it works as is with
`amika auth login --api-key-file` and `amika-hostd setup --non-interactive`. A
new file is created with mode `0600`. The command opens `--out` before it asks
the API for a key, so a path it cannot write is refused without minting a key.
If the key is created but the write still fails, the error names the key's id
so you can delete it in the web app's settings page; the value itself is lost.

```
Created API key "build-01-hostd" (key_01J..., scope organization, sk_...a1b2) and wrote it to /tmp/tmp.k3J9xQ/api-key
```

With `-o json`, the output is the API's `ApiKeySummary` schema (the create
response without its `value`), in the API's camelCase spelling:

```json
{"id":"key_01J...","name":"build-01-hostd","scope":"organization","obfuscatedValue":"sk_...a1b2","lastUsedAt":null,"createdAt":"2026-10-12T00:00:00.000Z","updatedAt":"2026-10-12T00:00:00.000Z"}
```

| Flag                        | Default        | Description                                                                                                                   |
| --------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `--name <name>`             |                | Name for the key, shown in the web app's settings. Required                                                                   |
| `--out <file>`              |                | File to write the key to. Required                                                                                            |
| `--scope <scope>`           | `organization` | `organization` (owned by your organization) or `user` (owned by you)                                                          |
| `--permission <permission>` |                | What an organization key can do: `org:access` or `end-users:act-as`. Required for an organization key; refused for a user key |
| `--force`, `-f`             | `false`        | Replace `--out` if it already exists                                                                                          |

A user-scoped key acts as you, and an organization-scoped API key has no user
behind it, so it cannot create one. An organization key must name one
permission: `org:access` gives full access to your organization, and
`end-users:act-as` makes a key that acts as your end-users. Only organization
owners can create an `end-users:act-as` key.

Requires `amika auth login` or `AMIKA_API_KEY`. When `--scope` is omitted, the
request leaves the field out and the API applies its default, `organization`.

### `amika auth extract`

Discover locally stored credentials from multiple sources and print shell environment assignments.

```bash
# Print assignments
amika auth extract

# Export for current shell session
eval "$(amika auth extract --export)"

# Use an alternate home directory
amika auth extract --homedir /tmp/test-home

# Skip OAuth credential sources
amika auth extract --no-oauth
```

| Flag               | Default | Description                                           |
| ------------------ | ------- | ----------------------------------------------------- |
| `--export`         | `false` | Prefix each line with `export`                        |
| `--homedir <path>` |         | Override home directory used for credential discovery |
| `--no-oauth`       | `false` | Skip OAuth credential sources                         |

See [auth.md](auth.md) for details on supported credential sources and priority.

---

## `amika secret`

Manage secrets in the remote Amika secrets store. See [secrets.md](secrets.md) for details on the env file format and usage.

### `amika secret extract`

Discover locally stored credentials and optionally push them to the remote store.

```bash
amika secret extract
amika secret extract --push
amika secret extract --push --only=ANTHROPIC_API_KEY,OPENAI_API_KEY
```

| Flag               | Default | Description                                                                               |
| ------------------ | ------- | ----------------------------------------------------------------------------------------- |
| `--push`           | `false` | Push discovered secrets to the remote store after confirmation                            |
| `--only <keys>`    |         | Comma-separated list of secret names to include (e.g. `ANTHROPIC_API_KEY,OPENAI_API_KEY`) |
| `--scope <scope>`  | `user`  | Secret scope: `user` (private) or `org` (visible to org members)                          |
| `--homedir <path>` |         | Override home directory used for credential discovery                                     |
| `--no-oauth`       | `false` | Skip OAuth credential sources                                                             |

### `amika secret push`

Push secrets to the remote store from inline arguments, environment variables, or a `.env` file.

```bash
amika secret push ANTHROPIC_API_KEY=sk-ant-xxx
amika secret push --from-env=ANTHROPIC_API_KEY,OPENAI_API_KEY
amika secret push --from-file=.env
amika secret push --from-file=.env CUSTOM_KEY=val --from-env=ANTHROPIC_API_KEY
```

| Flag                 | Default | Description                                                                        |
| -------------------- | ------- | ---------------------------------------------------------------------------------- |
| `--from-env <keys>`  |         | Comma-separated list of environment variable names to read and push                |
| `--from-file <path>` |         | Path to a `.env` file containing `KEY=VALUE` secrets. See [secrets.md](secrets.md) |
| `--scope <scope>`    | `user`  | Secret scope: `user` (private) or `org` (visible to org members)                   |

When multiple sources are used, positional arguments override `--from-file` values, and `--from-env` overrides both.

### `amika secret claude`

Manage Claude Code credentials for rig authentication. Credentials pushed here can be injected into sandboxes at creation time.

#### `amika secret claude push`

Push Claude Code credentials (API key or OAuth token) to the remote Amika secrets store. Scans your system for Claude credentials and lets you choose which one to push. On macOS, the keychain is also checked.

```bash
# Interactive — discover and select credentials
amika secret claude push

# Push with a custom label
amika secret claude push --name claude-oauth-work-laptop

# Push from a credentials file
amika secret claude push --from-file ~/.claude/.credentials.json

# Push a credential value directly
amika secret claude push --value '{"claudeAiOauth":{...}}'

# Auto-resolve by type (reads ANTHROPIC_API_KEY env var for api_key)
amika secret claude push --type api_key
```

| Flag                 | Default | Description                                                     |
| -------------------- | ------- | --------------------------------------------------------------- |
| `--name <label>`     |         | Human-readable label for the credential (prompted if omitted)   |
| `--value <string>`   |         | Credential value (skips interactive discovery)                  |
| `--from-file <path>` |         | Path to a credentials file (skips interactive discovery)        |
| `--type <type>`      | `oauth` | Credential type: `oauth` or `api_key`                           |

`--value` and `--from-file` are mutually exclusive.
When `--name` is omitted, the prompt defaults to `claude-oauth` for OAuth credentials and `claude-api-key` for API keys.

#### `amika secret claude list`

List pushed Claude credentials.

```bash
amika secret claude list
```

Output columns: `ID`, `NAME`, `TYPE`.

#### `amika secret claude delete`

Delete a Claude credential by ID.

```bash
amika secret claude delete <id>
```

### `amika secret ssh-keygen`

Generate a user-owned ed25519 keypair and upload only its public half. The
private key is written to `~/.ssh/amika_id_ed25519` and never leaves the
machine. The command also starts the dedicated one-key agent used for safe
forwarding into sandboxes.

```bash
# Generate a keypair and upload the public key
amika secret ssh-keygen

# Upload an existing public key instead of generating one
amika secret ssh-keygen --import ~/.ssh/id_ed25519.pub
```

| Flag              | Default   | Description                                                    |
| ----------------- | --------- | -------------------------------------------------------------- |
| `--name <label>`  | `default` | Name for the uploaded public key                               |
| `--import <path>` |           | Upload an existing `.pub` file instead of generating a keypair |
| `--force`         | `false`   | Replace an existing key of the same name                       |

Re-running this command is safe: an existing keypair at `~/.ssh/amika_id_ed25519` is reused rather than regenerated, so the upload is a no-op. `--force` is only needed when the name already holds *different* key material (for example when switching `--import` targets).

`--import` is also the fix when your public key is already registered (you uploaded it through the web UI, say) but your private key lives somewhere other than `~/.ssh/amika_id_ed25519`. Pointing it at that key's `.pub` re-uploads identical material as a no-op and updates [the managed SSH config](#the-managed-ssh-config) to name your key rather than the default path.

`amika secret ssh-key create` is an alias for this command.

### `amika secret ssh-key`

Manage the SSH public keys that authorize access to your rigs. Only public keys are uploaded; private key material stays on your machine.

Keys are identified by name, and a name is unique per user.

#### `amika secret ssh-key create`

Alias for [`amika secret ssh-keygen`](#amika-secret-ssh-keygen); same flags and behavior, including the `--force` rule for replacing a name that holds different key material.

#### `amika secret ssh-key push`

Upload a public key that already exists on this machine. Reads `~/.ssh/amika_id_ed25519.pub` unless `--from-file` names another file.

```bash
# Upload the default Amika public key
amika secret ssh-key push

# Upload a different key under a custom name
amika secret ssh-key push --name laptop --from-file ~/.ssh/id_ed25519.pub

# Replace the key currently stored under that name
amika secret ssh-key push --name laptop --force
```

| Flag                 | Default                       | Description                                |
| -------------------- | ----------------------------- | ------------------------------------------ |
| `--name <label>`     | `default`                     | Name for the uploaded public key           |
| `--from-file <path>` | `~/.ssh/amika_id_ed25519.pub` | Public key file to upload                  |
| `--force`            | `false`                       | Replace an existing key with the same name |

Re-pushing the *same* key material under an existing name is a no-op. Pushing *different* material under an existing name fails unless `--force` is passed. Only ed25519 keys are accepted, and the key's trailing comment is stripped before upload.

With `-o json` this emits the API's `SshPublicKeySummary` response unchanged (`id`, `name`, `public_key`, `scope`). Whether the push created or replaced a key is reported only in the text output.

#### `amika secret ssh-key list`

List uploaded SSH public keys.

```bash
amika secret ssh-key list
```

Output columns: `ID`, `NAME`, `KEY`. Aliased as `ls`.

#### `amika secret ssh-key delete`

Delete an SSH public key by ID. Aliased as `rm`.

```bash
amika secret ssh-key delete <id>          # prompts for confirmation
amika secret ssh-key delete <id> --force  # skips the prompt
```

| Flag            | Default | Description               |
| --------------- | ------- | ------------------------- |
| `--force`, `-f` | `false` | Skip confirmation prompt  |

With `-o json` the prompt is never shown, so `--force` is required.

Deleting a key does not revoke access on sandboxes that are already running; the removal applies the next time a sandbox is provisioned.

---

## `amika skill`

Coding agents drive `amika` far more reliably when they know its
non-interactive conventions: which commands take `-o json`, which need a
confirmation flag, and which open a terminal they cannot control. The
`amika-cli` agent skill teaches them that. It is built into the `amika`
binary, so the copy you install always matches the CLI you have installed.

### `amika skill install`

Install the `amika-cli` skill where Claude Code, Codex, and Cursor discover
skills. Exactly one of `--global` or `--local` is required.

```bash
# Install for Claude Code, Codex, and Cursor in your home directory
amika skill install --global

# Install into the current repository for Claude Code only
amika skill install --local --agents claude
```

| Flag       | Default               | Description                                                                                      |
| ---------- | --------------------- | ------------------------------------------------------------------------------------------------ |
| `--global` | `false`               | Install into your home directory                                                                 |
| `--local`  | `false`               | Install into the current project: the enclosing git repository root, else the working directory  |
| `--agents` | `claude,codex,cursor` | Comma-separated agents to install for; any of `claude`, `codex`, `cursor`                        |

Each agent reads skills from its own directory under the chosen root (`~` for
`--global`, the project root for `--local`):

| Agent    | Installed to               |
| -------- | -------------------------- |
| `claude` | `.claude/skills/amika-cli` |
| `codex`  | `.agents/skills/amika-cli` |
| `cursor` | `.agents/skills/amika-cli` |

Codex and Cursor share `.agents/skills`, so choosing both writes one copy. The
command prints each path it writes. An existing copy is replaced, which is how
you upgrade the skill after upgrading `amika`, and the output says when it
replaced one. With `-o json` it emits
`{"skill", "version", "scope", "installs": [{"path", "agents", "replaced"}]}`.

---

## Environment Variables

| Variable                    | Description                                                                                                                      |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `AMIKA_STATE_DIRECTORY`     | Override the default state directory (`~/.local/state/amika`). All state files are stored here when set                          |
| `AMIKA_API_URL`             | Override the remote API base URL (default: `https://app.amika.dev`). Used by commands that operate on remote rigs                |
| `AMIKA_WORKOS_CLIENT_ID`    | Override the WorkOS client ID for `amika auth login`. Changing `AMIKA_API_URL` may require changing this too                     |
| `AMIKA_RUN_EXPENSIVE_TESTS` | Gate expensive Docker rebuild integration tests during `go test`. No test currently opts into it                                |
