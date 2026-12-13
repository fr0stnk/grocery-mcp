# Scripts

These are helper scripts for setting up Grocery MCP. Run them from the repository root. They need only Python 3.10 or newer and its standard library.

Their tests are in `tests/` and use only `unittest`. They use temporary files and synthetic inputs without accessing the clipboard, SSH or a live registry. Run the tests from the repository root.

```sh
python3 -m unittest discover -s scripts/tests -v
```

| Script | Purpose |
|---|---|
| [`release_manifest.py`](release_manifest.py) | Verifies a successful image build, promotes its digests and prepares the release asset in separate GitHub Actions jobs. |
| [`set_rami_levy_tokens.py`](set_rami_levy_tokens.py) | Saves Rami Levy session headers and cookie into `.env`, from a browser's **Copy as cURL** |
| [`setup_openai_tunnel.py`](setup_openai_tunnel.py) | Saves the OpenAI tunnel ID and runtime key for the ChatGPT connection. Run it on the server. |
| [`sentinel-backup.sh`](sentinel-backup.sh) | Schedule or run an encrypted SQLite backup to private SFTP and restore from it into an empty Sentinel volume. |
| [`central-write-guard.js`](../server/src/db/central-write-guard.js) | Inspect or apply the Pi central write guard with Node.js or the pinned Grocery image. See the [cutover procedure](../deploy/README.md#guard-the-pi-database-during-cutover). |
| [`setup_deploy.py`](setup_deploy.py) | Sets up the GitHub environment, restricted deploy key, deploy gate, host key and credential copy. Run it from your computer. |
| [`deploy_gate.py`](deploy_gate.py) | Runs the restricted SSH command from a persistent location outside the checkout and holds a lock for each single-host deployment. |
| [`deploy_receiver.py`](deploy_receiver.py) | Applies a single-host release on the server when the gate admits it. Python 3.8 compatible. |

## Release verification

[`Test and publish images`](../.github/workflows/images.yml) runs the verifier on a version tag push. It uses Git, the GitHub CLI and Docker Buildx in CI. The offline tests replace those commands with synthetic data.

1. `check` validates the tag and package version at the full commit, reads both gitlinks and checks the numbered migrations.
2. `verify` reads four digest artifacts from the same successful `main` run attempt for that commit. It accepts a push or a manual run on `main`. It verifies the full SHA tags, exact index and child digests, both Linux platforms, image source labels and the combined image's embedded revisions. BuildKit attestation descriptors must reference a listed platform manifest.
3. `retag` checks every destination before copying any index by digest. Identical versions are safe to reuse. A conflicting digest stops the job. Registry checks and writes are separate operations. Concurrent writers can race and a failed run can leave a partial set of version tags.
4. `release` verifies all version tags against the approved manifest and checks that the Git tag still resolves to the commit. It creates the GitHub release with generated notes and `release-manifest.json`.

The asset records `tag`, `version`, `commit`, `submodules`, the latest source migration as `schemaVersion`, and `images` keyed by build target. Each image has a registry `name`, an OCI index `digest` and `platforms` mapping `linux/amd64` and `linux/arm64` to their manifest digests. The asset describes the published build only. For missing or expired evidence, follow the [release instructions](../CONTRIBUTING.md#versioning-and-releases).

## Other setup and deployment helpers

During cutover the Pi service requires its guard and Sentinel requires a writable database. Check both databases with `central-write-guard.js status` before routing clients. The [private peer configuration](../deploy/README.md#authenticated-cutover-backend) covers Sentinel's profile encryption key, member allowlist and compatibility for existing loopback clients.

The personal account pilot has a separate local HTTPS stand and acceptance command under `server/`. Both use a test OIDC issuer and disposable Sentinel and Pi databases. Use the stand to preview the signed-in store states and independent profile and delivery forms in a browser. [Run the personal account stand](../server/README.md#personal-account-stand)

Run `node --test test/public-registration.test.js` from `server/` for public account enrollment. The isolated HTTPS fixture checks expiring ALTCHA proofs, parallel replay, observed-IP limits, mail failure and resend limits, link and code confirmation, inert email preview, overlapping confirmation, fresh passkey claims, closing enrollment, the private provisioner socket and scoped MCP access. Run `node --test test/registration-maintenance.test.js` from `server/` for the fixed cleanup deadline, recovery and older-issuer behavior using temporary SQLite data and a stand-in issuer. At the pinned Pocket ID revision, run `go test -tags=exclude_frontend,unit ./internal/service -run TestGroceryEnrollmentExpiration` from `backend/` to check both write orders against the issuer's migrated SQLite schema. [Public registration setup](../deploy/README.md#public-registration)

Use `npm --prefix mail-relay run coverage` from the repository root to verify the private SES relay with synthetic sends. The fixture uses loopback HTTPS and mocks the SES transport. `node --test server/test/registration-mail.test.js` covers the mounted client token and CA. [Relay setup](../deploy/README.md#private-ses-mail-relay)

The store account routing stand uses the same test issuer and starts both private peers. Run `npm run test:store-routing` from `server/` to verify selection, account-specific prices, keyed replays, guard migration and restoration of the two fixture carts. [Run the routing stand](../server/README.md#store-account-routing-stand)

Run `npm run test:shufersal-login` from `server/` for the personal Shufersal pilot. It uses a test HTTPS origin at the Pi edge, a test OIDC issuer, private mTLS and isolated SQLite files. Its diagnostic reports synthetic cart snapshots and counters, login outcomes and secret-marker counts. [Run the stand](../server/README.md#personal-shufersal-stand)

Run `npm run test:store-sharing` from `server/` for shared-store acceptance. The fixture opens the MCP sessions before issuing grants from the personal account page. It checks role changes, one shared cart, a queued request during revocation and restoration of three synthetic carts. [Sharing and verification](../server/README.md#sharing-store-accounts)

Run `npm run test:store-account-status` from `server/` to check selected-account warnings, expiry, private link recovery and the return after OIDC. With Playwright installed the same test follows the first Shufersal link in mobile Chromium, connects a synthetic account and checks its selected cart through MCP. The diagnostic contains synthetic cart snapshots, status codes and browser assertions. [Status stand and mobile settings](../server/README.md#selected-account-status)

Run `node --test test/mcp-request-log.test.js test/cutover.test.js` from `server/` to check request diagnostics locally. The tests exercise synthetic HTTP and stdio traffic, dropped connections and request ID matching across a private mTLS relay. For service logs and retention, see [MCP request diagnostics](../deploy/README.md#mcp-request-diagnostics).

Run `node --test test/matching.test.js` from `server/` for recipe ingredient selection and checks that incompatible forms stay out of basket totals. The fixtures compare the manufacturer-confirmed chickpea GTIN with unconfirmed items of the same weight.

## `set_rami_levy_tokens.py`

On a server with the account page (`GROCERY_ACCOUNT_HTTP`), paste the same **Copy as cURL** there instead. The login is then kept encrypted in the database and takes priority over `.env`.

Rami Levy has no password login for the server. It uses the session headers of a logged-in browser instead. This script takes them from one copied request, so you never paste tokens by hand.

### Use

1. Log in at rami-levy.co.il, then open DevTools → **Network** → **Fetch/XHR** and reload.
2. Right-click a logged-in request to `www.rami-levy.co.il` or `www-api.rami-levy.co.il`, such as `cart`, and choose **Copy → Copy as cURL**. On Windows, choose the bash variant.
3. Run one of:

```sh
python3 scripts/set_rami_levy_tokens.py                    # updates .env in this checkout
python3 scripts/set_rami_levy_tokens.py --host my-server   # updates ~/grocery-mcp/.env on my-server over SSH
```

These tokens belong only on the server. [Automatic deployment](../README.md#automatic-deployment) neither sends nor accepts them, so renewing them with `--host` is never undone by a deploy.

Example output:

```
  bearer token    opaque token, expiry unknown
  ecomtoken       JWT, expires 2027-01-23 23:17 IST (in 1439.9 h)
  user agent      Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36
  cookie          12 cookies, cf_clearance present
Saved RAMI_LEVY_BEARER_TOKEN, RAMI_LEVY_ECOM_TOKEN, RAMI_LEVY_USER_AGENT, RAMI_LEVY_COOKIE to my-server:/home/me/grocery-mcp/.env
Clipboard cleared.
```

### What it writes

| `.env` variable | Taken from |
|---|---|
| `RAMI_LEVY_BEARER_TOKEN` | the `authorization` header, without `Bearer ` |
| `RAMI_LEVY_ECOM_TOKEN` | the `ecomtoken` header |
| `RAMI_LEVY_USER_AGENT` | the `user-agent` header |
| `RAMI_LEVY_COOKIE` | the `-b` argument or `cookie` header. Written only when the request has cookies, and otherwise left unchanged. |

- Only these lines are replaced. Everything else in `.env` stays as it is, including the Shufersal login and `RAMI_LEVY_STORE`.
- Values are written single-quoted, so Docker Compose reads them literally.
- The file is replaced atomically with mode `0600`. It is created if missing.

### Options

| Option | Meaning |
|---|---|
| `--host HOST` | Update the `.env` on an SSH host instead of locally |
| `--remote-env PATH` | The `.env` path on `--host` (default `~/grocery-mcp/.env`) |
| `--env-file PATH` | The local `.env` to update (default: the repository root's `.env`) |
| `--from-file PATH` | Read the cURL from a file, or from stdin with `-`, instead of the clipboard |
| `--dry-run` | Check and report only. Nothing is written and the clipboard is kept. |

### Checks and safety

- It refuses a request for any host other than Rami Levy, a request without all three headers, and a token whose JWT expiry has passed.
- It refuses values with a newline or a single quote, which `.env` cannot hold literally.
- It prints only token expiry times, the User-Agent and cookie names, never token or cookie values.
- Over SSH the values travel as JSON on stdin, never as command arguments, so they do not appear in the remote process list. The remote host needs `python3`.
- It clears the clipboard after a successful write. Supported clipboards are macOS (`pbpaste`), Wayland (`wl-paste`) and X11 (`xclip` or `xsel`). Elsewhere, use `--from-file`.

The tokens and cookie expire. Run the script again when the server reports `auth_expired` or `blocked_by_cloudflare`. The root README's [Credentials](../README.md#credentials) section explains each value, including `cf_clearance`'s binding to the browser's IP address and User-Agent.

## `setup_openai_tunnel.py`

This script configures the [ChatGPT tunnel](../tunnel/README.md). Run it on the server that runs `grocery-http`, from the repository root:

```sh
python3 scripts/setup_openai_tunnel.py
```

It asks for the tunnel ID, which is visible, and then the restricted runtime key (**Tunnels: Read + Use**), which is hidden. It writes:

- `tunnel/tunnel.yaml`, which holds the tunnel ID, the MCP URL `http://127.0.0.1:8791/mcp` and the health address `127.0.0.1:8792`. The config refers to the key by file path and does not contain it.
- `tunnel/secrets/openai-tunnel.key`, mode `0600`, in a `0700` folder.

Both are ignored by git. The script refuses a tunnel ID or key that does not look valid. The key is never printed or passed as an argument.

| Option | Meaning |
|---|---|
| `--mcp-url URL` | The MCP endpoint the tunnel forwards to (default `http://127.0.0.1:8791/mcp`) |
| `--health ADDR` | tunnel-client's health and admin address (default `127.0.0.1:8792`) |
| `--name NAME` | Write `tunnel/NAME.yaml` and `tunnel/secrets/NAME.key`. Use `extra` for the optional `tunnel-extra` service, which serves a second ChatGPT account. The health address defaults to `127.0.0.1:8793`. |
| `--keep-key` | Only rewrite the tunnel config, for example for a new tunnel ID, and keep the saved key |

## `setup_deploy.py` and `deploy_receiver.py`

These two scripts set up and carry out [automatic deployment](../README.md#automatic-deployment).

`setup_deploy.py` runs once from your computer:

```sh
python3 scripts/setup_deploy.py --host <ssh-host> --deploy-host <server-tailnet-ip>
```

1. It creates the GitHub environment `production` and limits it to `main`.
2. It installs the gate under `~/.local/state/grocery-deploy/`, generates an ed25519 key and installs its public half on the server with `restrict`, the gate as the forced command, and the configured Tailscale source ranges. The `from=` option limits the key even if SSH is reachable another way, such as a router port forward. Change it with `--key-from`. The private half becomes the `DEPLOY_SSH_KEY` secret, and the local copy is deleted.
3. It stores the server's tailnet address, user and ed25519 host key as variables, so the workflow can verify the server.
4. It reads the server's `.env` and tunnel files over SSH, and stores the Shufersal login, settings and tunnel keys as secrets and variables through `gh` on stdin. Values are never printed or passed as arguments. Rami Levy's session tokens are left on the server.

| Option | Meaning |
|---|---|
| `--checkout PATH` | The repository checkout on the server (default `~/grocery-mcp`) |
| `--repo OWNER/NAME`, `--environment NAME` | Target repository and environment (defaults: this checkout's repository and `production`) |
| `--skip-key`, `--skip-credentials` | Keep the current deploy key, or skip copying credentials |
| `--install-gate-only` | Upgrade an existing deployment key's forced command in place, retaining the key, source restrictions and GitHub settings |

`deploy_gate.py` checks the host's deployment mode before starting the checkout's receiver. It returns `DEPLOY_BLOCKED` with a nonzero status while the operator has paused single-host updates during a [Sentinel cutover](../deploy/README.md#hold-single-host-deployments-during-cutover), while another deployment holds the lock, or when it cannot read deployment state.

`deploy_receiver.py` refuses Rami Levy session tokens, which belong to the server. It also refuses releases that do not contain the receiver itself, such as v0.1.0. It accepts only a release tag, known setting names and the `main` or `extra` tunnel, and it rejects requests over 64 KiB. Each deploy goes like this:

1. It backs up `.env` and the tunnel files, then writes the new values together with `GROCERY_IMAGE_TAG`.
2. It checks out the tag and its submodules.
3. It pulls that version's images and restarts `grocery-http` and the configured tunnels, and `pocket-id` (profile `auth`) when it already exists on the server. Pocket ID is started once by hand, and its image is pinned by digest, so a deploy recreates it only when a release changes its image or settings.
4. It waits up to 4 minutes for `/health` and each tunnel's `/readyz`.

On any failure it restores the backups and the previous commit and restarts the services. It never prints secret values. Its tests stub git and Docker.


## Sentinel SQLite backup

The backup job uses Sentinel's SQLite data volume. With the optional cart route enabled, the Rami Levy cart and its sync journal live on Pi. See the [two-host deployment guide](../deploy/README.md#private-sentinel-and-pi-deployment).

Run `node --test test/rami-cart-confirmation.test.js test/cart-syncs.test.js test/cart-rpc.test.js` from `server/` to check Rami Levy write verification and idempotency with synthetic carts and temporary SQLite. [Cart diagnostics](../deploy/README.md#mcp-request-diagnostics)

For an authenticated cutover rehearsal, assign the candidate its own SQLite volume and backup project. The store executor, credentials and cart journal on Pi stay outside the Sentinel archive. See the [cutover backend setup](../deploy/README.md#authenticated-cutover-backend).

With store account routing enabled, preserve the Pi account directories alongside the guarded Pi database. Sentinel's archive retains selections. Take paired snapshots before moving to schema 4 so the [schema-3 rollback](../deploy/README.md#store-account-routing) has compatible inputs.

`sentinel-backup.sh backup` takes an online snapshot with the Sentinel CI image, sends an authenticated AES-256-GCM archive and its SHA-256 file to private SFTP, and keeps the newest configured number of archives in each location. The script uses a dedicated SSH configuration and strict host-key checking. `sentinel-backup.sh restore ARCHIVE` downloads both files, checks the hash, authentication and SQLite integrity, and installs the database only if the destination has no database. The [deployment guide](../deploy/README.md#sentinel-backup-and-restore) has the timer, paths and restore procedure.
