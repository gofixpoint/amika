# Runtime provider

[Runtime](https://withruntime.com) runs Firecracker microVMs ("sandboxes").
This provider drives them through the Runtime REST API
(`https://api.withruntime.com/v2`, spec at
<https://api.withruntime.com/v2/openapi.json>) with the small client in
`internal/client.ts`. It does not use the `withruntime` package.

## Configuration

| Variable          | Purpose                                               |
| ----------------- | ----------------------------------------------------- |
| `RUNTIME_ENABLED` | `true` turns the provider on                          |
| `RUNTIME_API_KEY` | An `rtkey_…` bearer API key                           |
| `RUNTIME_API_URL` | Optional API base URL (`https://api.withruntime.com`) |

Key-pair keys (`rtsk_…`) sign every request, which this client does not
do; the provider refuses them.

## What a sandbox boots from

`CreateSandboxProviderInput.snapshot` is `runtime` (Runtime's default
image, Ubuntu 24.04), or an image (a name, `name:version`, or an id) such
as a version this provider captured.

## How the contract maps to Runtime

- **Secrets.** Create passes `secrets: []`. Left out, Runtime gives a new
  sandbox every secret of the project whose scope admits it, where anyone
  with a shell in the rig could read them.
- **Identity tokens.** Every Runtime machine can get a signed OIDC token
  for itself
  ([identity tokens](https://withruntime.com/docs/identity-tokens.md)),
  and create cannot turn that off. A cloud trust policy that admits every
  machine of the Runtime organization (`org:<org-id>:*`) admits Amika rigs
  too; a policy should name the images it trusts instead.
- **Create.** Create posts once with one `Idempotency-Key`, resends while
  the outcome is unknown, and finishes within 240 seconds, keeping 65 of
  them to clean up a failure: the control plane runs a create in a request
  with a 300-second limit. The sandbox is created with
  `deleteAfterSeconds: 1800`, cleared (`:update`) as the last step, so a
  create cut off before it ends cannot leave an untracked sandbox for
  good. After a failed create, the provider finds any sandbox made under
  the create's `amika-create-id` label and deletes it; one it cannot
  delete is named in a `SandboxLeftBehindError`.
- **User and home.** Runtime logs in as `runtime` (or `root`). Create makes
  the `amika` rig user (home `/home/amika`, passwordless `sudo`) before it
  returns. Commands run as `amika` through `sudo`, and files are written
  through a staging file under `/workspace`, then piped into place as
  `amika` (`../shared/rig-user.ts`). Runtime keeps only the latest 1 MiB of
  a command's output, so reads go through a staged copy, read back as raw
  bytes.
- **Size.** Free-form: `vcpu`, `memoryGB`, and `diskGB` as requested, up to
  the plan's per-machine limits.
- **Stop and start.** Runtime has no stopped state: `stop` pauses
  (`:pause`), `start` resumes (`:resume`). A pause reads as `stopped`.
  `autoStopInterval` sets the idle pause (`idlePauseSeconds`, 60 seconds to
  a day, or 0 for never); a command, file call, or preview visit wakes the
  sandbox.
- **Exec.** argv `bash -c`, streamed as NDJSON, at most 30 minutes (exit
  code 124 after that). When Runtime cuts a stream, or the stream breaks,
  the provider reads the rest from the process's output, from where the
  stream stopped (output comes as base64, so that point is exact).
  Output Runtime dropped before it was read fails a buffered command and
  is noted on a streamed command's stderr.
- **Services.** Each service port gets a private preview. Its URL carries a
  signed token as `?runtime_preview_token=`, valid for seven days; a
  refresh signs a new one. Runtime allows a token no later end than the
  API key that signs it, so a key that expires within seven days is not
  supported.
  Previews have no labels: the sandbox's `amika-preview-ports` label
  records the ports Amika serves (written with `If-Match` on the
  sandbox's revision), and route sync deletes only the previews on those
  ports, rotating their tokens first, since a preview made again on the
  port has the same address. A port stays recorded once added, so a
  preview a racing refresh makes again is deleted by the next sync.
  A port whose services all authenticate every request themselves
  (`authenticatesItself`: amikad, behind its connect token) gets a public
  preview instead, so its URL carries no token and SSH can reach it.
- **Staged files.** `removeInjectedSecrets` removes the staging folder
  (`/workspace/.amika-staging`) before a snapshot.
- **Snapshots.** Capture saves the **disk only**, as the next version of an
  image (`:snapshot` with `image`). A plain Runtime snapshot also keeps
  memory, which a scrub cannot clean. The handle is the version's id.
- **Names.** Runtime sandbox names have undocumented rules, so create sends
  none; the exact name rides in the `amika-sandbox-name` label.
- **Not supported:** Runtime's own SSH (Amika's SSH goes through amikad's
  public preview), auto-delete, and account sizes.

## Running the contract suite

```bash
TEST_SANDBOX_CONTRACT_PROVIDER=runtime \
TEST_SANDBOX_CONTRACT_SNAPSHOT=runtime \
RUNTIME_API_KEY=rtkey_... \
pnpm --filter @amika/sandbox test:integration
```
