# Orble provider

[Orble](https://orble.tech) runs Debian VMs ("boxes") that suspend when
idle and resume with their programs intact. This provider drives them
through the Orble REST API (`https://orble.tech/v1`) with the small client
in `internal/client.ts`. Orble publishes no API reference; the paths and
shapes follow its official SDK (`@orble/sdk`). The provider does not use
the SDK.

## Configuration

| Variable        | Purpose                                      |
| --------------- | -------------------------------------------- |
| `ORBLE_ENABLED` | `true` turns the provider on                 |
| `ORBLE_API_KEY` | An `orble_…` API key                         |
| `ORBLE_API_URL` | Optional API base URL (`https://orble.tech`) |

## What a box boots from

`CreateSandboxProviderInput.snapshot` is `debian-13` (Orble's own image)
or the name of a snapshot in the account.

## How the contract maps to Orble

- **Id.** A box is addressed by its name, which create picks
  (`internal/names.ts`), so the provider sandbox id is the box name. Each
  create adds a random suffix, so a box whose create answer was lost can
  be found and deleted by name without touching another box. When that
  delete fails, or Orble has no such box yet, create throws
  `SandboxLeftBehindError` with the name, so the caller can delete it
  later.
- **User and home.** Orble logs in as `agent`. Create makes the `amika` rig
  user (home `/home/amika`, passwordless `sudo`) before it returns.
  Commands run as `amika` through `sudo`, and files go through a staging
  file under `/home/agent` (`../shared/rig-user.ts`).
- **Size.** Orble has three sizes: `s` (2 vCPU, 4 GiB), `m` (4/8), and `l`
  (8/16), each with a 64 GiB disk. Any other size is refused.
- **Stop and start.** Orble has no stop call, only suspend, which keeps
  memory and programs. `stop` powers the guest off from inside (`sync`,
  then `poweroff`) and waits until Orble reports the box `stopped`: its
  disk stays, its memory and programs do not. `start` resumes the box,
  which boots a stopped one. Orble also suspends an idle box after about
  100 seconds, keeping its memory, and a command, file call, or SSH login
  wakes it. The idle time cannot be set; an `autoStopInterval` of 0 keeps
  the box awake (`keep_awake`).
- **Exec.** `bash -c` through Orble's exec, which holds a request about 50
  seconds and then hands back a job to poll. A command runs at most 10
  minutes (exit code 124), keeps only the **last 64 KiB** of each stream,
  and does not stream. Orble has no stdin; the provider stages the input as
  a file and pipes it in.
- **Files.** Orble writes at most 8 MiB at a time, so a larger file goes in
  parts that a command joins. Reads go through a staged copy, read back in
  chunks, because command output is capped.
- **SSH keys.** Orble creates no box until the account has an SSH key on
  file ("add an SSH key first"). Amika never uses Orble's SSH and adds no
  key: the account's owner adds one (`orble keys add`) before connecting
  it. Create turns Orble's refusal into `OrbleSshKeyRequiredError`, which
  says so, and `listOrbleSshKeys` (from `@amika/sandbox/orble-ssh-keys`)
  lets a control plane check at connect.
- **Services.** Each service port is an Orble shared port at its own HTTPS
  address. A port is shared by token: its URL carries the token as
  `?orble_preview_token=`, and Orble answers 404 without it. A port whose
  services all authenticate every request themselves (`authenticatesItself`:
  amikad, behind its connect token) is shared public, so its URL has no
  token and SSH's WebSocket reaches it. The box's
  `/home/agent/.amika-shared-ports` records the ports Amika shares, and
  route sync stops sharing only those. A port the account's members shared
  themselves is never changed or unshared, even when a service wants it.
  The rig user has sudo and can edit the record, so the record is signed
  with a key made from the Orble API key, and a token port's entry holds a
  hash of its token, which Orble must still list before Amika unshares it.
  An edited or replayed record therefore makes Amika unshare less, never a
  member's port. A public route holds no such token, so Amika never
  unshares a public port; only amikad's is, and amikad checks its own.
  Orble shares public and token ports only for an account that has added
  credit (`orble topup`), and at most 20 per account, so an account holds
  about 10 rigs that serve amikad and Pi Web, or 20 with amikad alone.
- **Not supported:**
  - Snapshots: an Orble snapshot always keeps memory and running programs,
    which a scrub before capture cannot clean.
  - Listing: boxes take no labels, so the listing could not tell Amika's
    boxes from the account's others.
  - Minted SSH access, auto-delete, and account sizes.

## Running the contract suite

```bash
TEST_SANDBOX_CONTRACT_PROVIDER=orble \
TEST_SANDBOX_CONTRACT_SNAPSHOT=debian-13 \
ORBLE_API_KEY=orble_... \
pnpm --filter @amika/sandbox test:integration
```
