# boxd provider

[boxd](https://boxd.sh) runs Ubuntu microVMs ("machines"). Its API is gRPC
only (`boxd.api.v1.BoxdApi` at `boxd.sh:9443`), so this provider uses boxd's
SDK (`@boxd-sh/sdk`, pinned) instead of a fetch client.

## Configuration

| Variable       | Purpose                                                    |
| -------------- | ---------------------------------------------------------- |
| `BOXD_ENABLED` | `true` turns the provider on                               |
| `BOXD_API_KEY` | A `bxd_…` API key                                          |
| `BOXD_API_URL` | Optional gRPC endpoint (`https://boxd.sh:9443`, Frankfurt) |

## What a machine boots from

`CreateSandboxProviderInput.snapshot` is `ubuntu:24.04` (boxd's default
image) or another image ref boxd accepts.

## How the contract maps to boxd

- **User and home.** boxd logs in as `boxd`. Create makes the `amika` rig
  user (home `/home/amika`, passwordless `sudo`) before it returns.
  Commands run as `amika` through `sudo`, and files go through a staging
  file under `/home/boxd` (`../shared/rig-user.ts`).
- **Isolation.** Create sets `isolated`: the machine gets none of the boxd
  org's peers, in-VM boxd CLI, credentials, or integrations.
- **Size.** boxd has four classes, each with a 100 GB disk: 1 vCPU and
  4 GiB, 2/8, 4/16, and 8/32. Any other size is refused.
  `provider.account.sizes()` returns the classes under the org's quota
  (`GetOrgMachineDefaults`).
- **Stop and start.** `stop` powers the machine off (disk kept). boxd's
  stop kills the VM with no guest shutdown, so `stop` runs `sync` first
  (best effort, up to a minute). boxd also suspends an idle machine with
  its memory kept; `autoStopInterval` sets that timeout, `0` turns it
  off, and a command wakes the machine. boxd cannot stop a sleeping
  machine, so `stop` wakes it first.
- **Exec.** boxd's `Exec` stream, with stdout and stderr apart. boxd has no
  time limit; the provider stops a command after 30 minutes.
- **Services.** Each service port gets a named HTTPS route, `amika-<port>`,
  at `https://amika-<port>.<machine>.<zone>`. Like E2B's port URLs, it has
  no token: anyone with the address reaches the port, and each service
  guards itself (amikad checks its connect token). A new route answers
  once boxd has its certificate, in about 20 seconds. Route sync deletes
  only `amika-` routes on ports no service uses.
- **The default route.** Every machine also has `https://<machine>.<zone>`,
  which in its `auto` mode follows any common port the machine listens on
  (80, 3000, 8080, ...) and would publish it. Create, refresh, and sync pin
  it to port 1, where nothing listens.
- **Bot protection** is left as the boxd org sets it. Named routes are not
  held to its browser check, so the SSH WebSocket and the server's status
  check pass.
- **Not supported:**
  - Snapshots: a boxd snapshot always keeps memory and running programs,
    which a scrub before capture cannot clean.
  - Minted SSH access: an API key cannot link an SSH key. Amika's SSH
    goes through amikad's named route.
  - Auto-delete.

## Running the contract suite

```bash
TEST_SANDBOX_CONTRACT_PROVIDER=boxd \
TEST_SANDBOX_CONTRACT_SNAPSHOT=ubuntu:24.04 \
BOXD_API_KEY=bxd_... \
pnpm --filter @amika/sandbox test:integration
```
