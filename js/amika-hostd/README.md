# amika-hostd

Bring your own compute (BYOC): run Amika Rigs on your own machines.

`amika-hostd` is a daemon you install on a machine you control. It registers
that machine with the Amika control plane as a _host_, and runs each Rig on it
as a local VM. You keep using the same `amika` CLI and web UI: a Rig created
with `--host <hostname>` runs on your hardware instead of Amika Cloud.

The VMs and their disks stay on your machine. The daemon dials out to Amika's
gateway, so the machine needs no open port: it works behind a home router.
Creating and managing a rig goes through Amika, which authenticates the request
and forwards it down that connection to your daemon. If you would rather expose
a port yourself, through ngrok or Cloudflare Tunnel, the daemon can
[listen on one](#listening-on-a-port) instead.

## Requirements

- Linux x86_64 or arm64 with glibc 2.34+ and KVM, or macOS on Apple silicon.
  On Windows 11, a WSL 2 distribution counts as Linux; see
  [WSL 2 on Windows](#wsl-2-on-windows).
- `e2fsprogs`, only if a rig size has a disk under 20 GiB: smolvm shrinks its
  template with `resize2fs`
- Outbound HTTPS from the machine to Amika. A [listening](#listening-on-a-port)
  host also needs a way to expose a port to the internet.
- A user-scoped Amika API key, from **Settings → API keys** at
  [app.amika.dev](https://app.amika.dev/settings/api-keys). Amika hands a
  host the credential for its gateway only for a person, so an
  organization-scoped key is refused. A [listening](#listening-on-a-port)
  host can use either, and is better off with an organization key, which
  outlives the person who made it.

The installer adds Node.js if the machine doesn't have it. `amika-hostd setup`
installs what each runtime you choose needs, such as
[smolvm](https://smolmachines.com) for Linux VMs.

## Run a BYOC rig

### 1. Install the daemon on your host

```bash
curl -fsSL https://raw.githubusercontent.com/gofixpoint/amika/main/install-amika-hostd.sh | sh
```

It installs only amika-hostd and Node.js. [Installation](docs/installation.md)
lists what each step puts where, and how `--uninstall` removes it again.

### 2. Set it up

```bash
amika-hostd setup
```

It asks for the host's name and your Amika API key, and generates the secret
key the control plane uses to reach this daemon. It then asks which rigs the
host runs, and installs what each one you turn on needs:

- Linux VMs (`smol`, on by default): smolvm
- macOS VMs (`lume`, Apple Silicon only; see [macOS rigs](#macos-rigs-lume)):
  Lume
- the machine itself (`bare_metal`; see [Bare-metal rigs](#bare-metal)):
  amikad

Secrets go in the system keychain. On a server with no keychain, set
`secret_store = "file"` in the config first: the daemon reads
`$XDG_CONFIG_HOME/amika-hostd/config.toml` (`~/.config/...` by default) if it
exists and `/etc/amika-hostd/config.toml` otherwise, never both.
[Setup and secret storage](docs/setup-and-secrets.md) covers what setup asks,
`setup --non-interactive` for scripts, and how each store keeps the secrets.

To have an AI agent set up the host, point it at `amika-hostd setup --skill`.
That prints step-by-step instructions it can follow without prompts, including
whether to use the gateway or listen on a port, and how to get the API key
without seeing it.

### 3. Start it

```bash
amika-hostd up
amika-hostd status   # is the daemon up? exits 0 if so, 3 if not
```

This registers the host with Amika, enrols it with Amika's gateway, starts the
daemon connected to that gateway, and starts smolvm alongside it. Amika assigns
the host's address; there is no URL to give it.

Once a host has been enrolled, `up` no longer needs the API key: after a
reboot or a crash, `amika-hostd up` with no key starts the daemon from the
stored enrolment without contacting Amika. Config changes reach Amika on the
next `up` with a key. A host that listens on a port always needs one.

To expose a port yourself instead, see
[Listening on a port](#listening-on-a-port).

### 4. Create a rig on the host

```bash
amika host list                                       # confirm it registered
amika rig create dev-box --host <hostname> --size small
```

The first `up` downloads the preset images in the background, and a rig created
before that finishes can time out. `up` says so, and logs the progress.

In the web UI, pick **Your hosts** in the create-rig panel, then the host.

### 5. Stop the host

```bash
amika-hostd down
```

Stops the daemon and the VMs it is running, keeping their disks. The next `up`
brings the daemon back, but not the rigs: start those with `amika rig start`.

## Listening on a port

A daemon can instead bind `127.0.0.1:3020` and let you expose it, through
[ngrok](https://ngrok.com) or
[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/),
say. Set `transport = "listen"` in the config, above its first `[` line (or
set `AMIKA_HOSTD_TRANSPORT=listen`, which overrides the config), run
`amika-hostd up`, then tell Amika where to find it:

```bash
ngrok http 3020                                    # in another terminal
amika-hostd register-url https://<your-tunnel-url> # the URL ngrok printed
```

`amika-hostd up` prompts for this URL when the host doesn't have one yet, so
you can paste it there instead. Prefer HTTPS at the root of its own hostname on
the default port, as a tunnel URL gives. `register-url` takes a path, an
explicit port or plain http and warns: rigs and service tokens still work, but
browsers cannot open the host's previews, since a browser logs in to a preview
with a cookie that needs the host's own https origin. Browser previews and
`rig ssh` reach a listening daemon directly, on a credential Amika signed, so
do not restrict the tunnel to Amika's own traffic.

A host set up before the gateway was the default, whose config has no
`transport` line, moves to the gateway on its next `up`, which drops its
registered URL. Add `transport = "listen"` to keep it listening.

## Bare metal

The `bare_metal` runtime makes the machine itself one rig: Amika gives you
SSH to a machine you already set up, logged in as your own account, with no
VM in between. Nothing is copied onto the machine (no secrets, agent
credentials, repositories or setup scripts), and Amika cannot run commands
on it beyond the fixed `amikad` commands that set up the SSH bridge. Agent
sessions, the web terminal and reading rig files are not available on a
bare-metal rig.

It runs on macOS and Linux, and needs an `sshd` binary (macOS ships one; on
Linux install `openssh-server`; the system service need not run, since
amika-hostd runs its own sshd unprivileged on loopback). It runs beside VM
rigs on the same host. To add it to a host:

```bash
amika-hostd capabilities update --enable bare_metal
```

For a host whose only rig is this machine, answer no to Linux VMs and yes to
this machine when `amika-hostd setup` asks.

Either way amika-hostd installs `amikad` into its own data directory (no
`sudo`) and reports the CPUs, memory and disk it detects. Create the rig
with `amika rig create --host <host> --runtime bare_metal`.

## macOS rigs (Lume)

On an Apple Silicon Mac, the `lume` runtime runs macOS rigs as VMs, through
[Lume](https://github.com/trycua/cua/tree/main/libs/lume). Each rig is a clone
of a macOS image built on that Mac. Building it is large: it downloads a
macOS restore image from Apple (about 20 GB) and keeps it for a rebuild,
needs about 50 GB of free disk, and takes 30 minutes or more. So Lume is off
unless you turn it on, by
answering yes when `amika-hostd setup` asks, or later with:

```bash
amika-hostd capabilities update --enable lume
```

Either way amika-hostd installs Lume into `~/.local/bin` if it is missing (no
`sudo`) and adds the `macos-coder` preset, with its own sizes: `macos-small`
(4 vCPUs, 8 GiB memory), `macos-medium` (6, 12 GiB) and `macos-large` (8, 16
GiB), each with a 100 GiB disk. The daemon then builds its image,
`amika-macos-coder`, in the background, as it downloads Linux rig images:
setup does not wait for it. Until it is built, a macOS rig is refused, saying
Lume has not finished setting up; the daemon's log shows the progress. A
failed build is logged, and the next `amika-hostd up` or `reload` picks up
where it stopped. Then create a rig with
`amika rig create --host <host> --runtime lume`. macOS runs at most two macOS
VMs at a time, and Lume rigs have no snapshots.

## WSL 2 on Windows

On Windows 11, amika-hostd runs inside a WSL 2 distribution as on any Linux
host, and runs Linux VM rigs there with KVM. Install and set it up from a
WSL terminal with the steps above. These notes assume systemd is on in the
distribution, as on a new Ubuntu install (`[boot]` `systemd=true` in
`/etc/wsl.conf`). A few things work differently from a Linux machine:

- **KVM.** WSL 2 on Windows 11 gives a distribution `/dev/kvm` through
  nested virtualization, which is on by default. If setup says `/dev/kvm`
  was not found, check that `%UserProfile%\.wslconfig` does not set
  `nestedVirtualization=false` under `[wsl2]`, then run `wsl --shutdown`
  from Windows and open the distribution again.
- **The `kvm` group.** If setup says this user cannot use `/dev/kvm`, run
  `sudo usermod -aG kvm $USER`, then restart the distribution so your shell
  gets the group: `wsl --terminate <distribution>` from Windows, then open
  it again. `id -nG` should list `kvm`.
- **Secrets.** A new Ubuntu distribution has no keyring, so setup stops,
  saying `secret-tool` is not installed. Keep the secrets in files instead
  by setting `secret_store = "file"` in the config before you run setup.
  If you install a desktop keyring (GNOME Keyring, say), it starts locked
  after Windows restarts or WSL shuts down, so the first `amika-hostd up`
  after that asks for its password in a window that can open behind the
  terminal. If no answer comes within 60 seconds, the command stops; run it
  again and answer the prompt. With no Windows desktop session to show the
  window in, as when you connect to Windows over SSH, no prompt appears and
  the command says the keyring is locked. Use the file store on a machine
  nobody sits at.
- **After a restart.** amika-hostd does not start itself. Open the
  distribution, run `amika-hostd up`, then start your rigs with
  `amika rig start`.
- **Stopping WSL.** `wsl --shutdown` stops the rigs without a clean
  shutdown, and a rig that was running then loses its disk on the next
  `up` ([#689](https://github.com/gofixpoint/amika/issues/689)). Run
  `amika-hostd down` first, which stops rigs and keeps their disks, and do
  the same before `wsl --terminate` or restarting Windows. WSL also stops a
  distribution within a minute or so of its last terminal closing, and
  amika-hostd does not keep it running, so that stop is a hard stop too.
  While the host serves rigs, keep a WSL terminal open, or turn idle stops
  off with `instanceIdleTimeout=-1` under `[general]` in
  `%UserProfile%\.wslconfig`, then run `wsl --shutdown` once so WSL reads
  it.

## Configuration

The config file from step 2 sets the hostname, how Amika reaches the host, the
rig sizes this host offers, and the preset images it boots. Every `up`
publishes the sizes to Amika, so the file is the source of truth for them.
Preset images stay local: this host pins the version it boots. Edit the file
and restart the daemon either way.

See `config.example.toml` for every key, and
[Configuration](docs/configuration.md) for each setting's environment variable,
preset images, and the image cache.

## Managing hosts

| Command                        | What it does                                   |
| ------------------------------ | ---------------------------------------------- |
| `amika host list`              | List your organization's hosts and their sizes |
| `amika host get <hostname>`    | Show one host and the sizes it offers          |
| `amika host delete <hostname>` | Delete a host and its stored secret            |

Hosts register themselves, so there is no `amika host add`. Deleting a host
leaves the machine alone: run `amika-hostd down` there, or it registers again
on the next `up`.

## Links

- [BYOC guide](https://docs.amika.dev/guides/byoc)
- [`amika host` reference](https://docs.amika.dev/reference/cli)
- [AGENTS.md](./AGENTS.md) for how the daemon works internally, with an index
  of the detail docs in [`docs/`](./docs/)
