# Deploy

Files for Grocery MCP’s optional public sign-in and private two-host deployments.

| File | What it is |
|---|---|
| `nginx/grocery.conf.example` | nginx reverse proxy with TLS for two hosts: `grocery.example.com`, which serves only `/mcp`, `/.well-known/oauth-protected-resource*` and `/health` from the public listener on `127.0.0.1:8796` and returns 404 for everything else; and `id.example.com`, which serves Pocket ID on `127.0.0.1:1411`. |

The sign-in service itself is the `pocket-id` service in `../compose.tunnel.yaml`, under the `auth` profile:

- It is pinned by digest to `ghcr.io/fr0stnk/pocket-id:v2.19.3-cimd1`: Pocket ID v2.19.3 plus the upstream fix [69d2310](https://github.com/pocket-id/pocket-id/commit/69d2310633), built from source in the [fr0stnk/pocket-id](https://github.com/fr0stnk/pocket-id/tree/fr0stnk/v2.19.3-cimd1) fork. v2.19.3 refuses a client ID metadata document whose preferred token auth method is not `none`, even when it lists `none` as supported, which is how ChatGPT's reads, so ChatGPT could not connect without a pre-registered client. The image is distroless and runs as the same non-root user (65532) as the official one, with a read-only filesystem, no capabilities and `no-new-privileges`. Switch back to `ghcr.io/pocket-id/pocket-id` once a v2 release includes the fix.
- It uses host networking bound to `127.0.0.1:1411`, so it is reachable only through the proxy.
- If nginx runs in a Docker bridge container, loopback on the host is out of its reach. Bind both listeners to the bridge's gateway instead (`POCKET_ID_HOST`, and the host part of `GROCERY_PUBLIC_HTTP`), set `POCKET_ID_TRUST_PROXY` to the bridge subnet, and point the example's `proxy_pass` lines at that gateway. `docker network inspect <network>` shows both.
- Its database and uploads live in the `pocket-id-data` volume. Back that volume up together with `.env`: `POCKET_ID_ENCRYPTION_KEY` is needed to read it.

Follow the step-by-step checklist in [`../server/README.md`](../server/README.md#deploying-sign-in), from DNS and certificates to the first connector. Replace `example.com` with your domain everywhere. Keep real domains and addresses out of the committed files.

Before enabling the profile, check the files with:

```sh
docker compose -f compose.yaml -f compose.tunnel.yaml --profile auth config -q
sudo nginx -t
```

## MCP request diagnostics

Pi's `grocery-http` and Sentinel's `sentinel` Compose services send structured MCP diagnostics to stderr. Both use Docker's `json-file` driver with two files of up to 5 MB per container. Inspect them with `docker compose logs grocery-http` or `docker compose logs sentinel` using the running project's Compose files and environment. Use the client-facing `x-grocery-request-id` to find the Pi ingress record and its Sentinel dispatch record if the request was relayed.

Set `GROCERY_MCP_REQUEST_LOG=0` in the relevant project's environment to disable diagnostics on that service. To disable them on both sides, set it on both hosts. The stdio launcher and bridge write to the invoking client's stderr, whose retention is controlled by that client. The documented `docker compose run --rm` launcher removes the one-shot container and its Docker logs when it exits. [Fields and timing](../server/README.md#mcp-request-diagnostics)

Pi cart logs use `event: "rami_cart_sync"` and share the authenticated MCP `request_id`. The journal's `operation_id` stays the same across replays. The record includes the adapter commit, write and verification outcomes, elapsed time, separate totals and up to 100 numeric product IDs with safe quantity and stock evidence. HTTP status and reason fields contain only values surfaced by the adapter. Its successful sync interface currently omits HTTP status and the retailer's business status. Logs exclude account references, product names, addresses and raw request or response bodies. The same switch controls these records.

## Private Sentinel and Pi deployment

Run these from separate clean checkouts on each host. Keep their environment files outside Git. Both projects use the combined CI image published for amd64 and arm64. Replace the example with the same published `sha-<commit>` tag or `@sha256:<digest>` on both hosts. Record the image index digest and the manifest digest for each host's architecture with `docker buildx imagetools inspect <image>`.

On the Pi, copy `pi-gateway.env.example` to a private `/etc/grocery-pi-gateway/env`. Set both tailnet IPv4 addresses, an unused private port, the branch configured in the regular Pi MCP, and the existing Shufersal session volume. Read the volume name from the regular container's `docker inspect` mounts. Copy any configured delivery overrides or adapter-only search switches to the gateway environment. The regular loopback MCP must be running at `GROCERY_PI_MCP_PORT`. Permit the Sentinel node to reach the gateway port in the tailnet policy. The application also checks the peer address on the socket.

```sh
docker compose -p grocery-pi-catalog --env-file /etc/grocery-pi-gateway/env -f compose.pi-gateway.yaml config -q
docker compose -p grocery-pi-catalog --env-file /etc/grocery-pi-gateway/env -f compose.pi-gateway.yaml pull
docker compose -p grocery-pi-catalog --env-file /etc/grocery-pi-gateway/env -f compose.pi-gateway.yaml up -d
```

On Sentinel, copy `sentinel.env.example` to `/opt/grocery-sentinel/sentinel.env`. Set the Pi tailnet address and port, an unused loopback port, and paths for encrypted staging and the key. Compose creates the persistent `grocery-sentinel_sqlite` volume and applies migrations at startup. Install the backup directories and key before scheduling backups.

```sh
docker compose -p grocery-sentinel --env-file /opt/grocery-sentinel/sentinel.env -f compose.sentinel.yaml config -q
docker compose -p grocery-sentinel --env-file /opt/grocery-sentinel/sentinel.env -f compose.sentinel.yaml pull sentinel
docker compose -p grocery-sentinel --env-file /opt/grocery-sentinel/sentinel.env -f compose.sentinel.yaml up -d sentinel
```

From a trusted client, forward the loopback port and check the health JSON. Set the MCP client to `http://127.0.0.1:18991/mcp`. Confirm `server_info` reports the same full commit and `readOnly: true`. Test `search_all_stores` with a Hebrew catalog query and check both store results. Trying `save_preference` returns a read-only tool error.

```sh
ssh -N -L 18991:127.0.0.1:18991 sentinel.example.com
```

```sh
curl --fail --silent --show-error http://127.0.0.1:18991/health
```

A healthy local response shows `mcp: true`, `sqlite.ok: true`, `sqlite.journalMode: "wal"` and the greatest applied migration. `pi.reachable` checks the gateway and `pi.upstream` checks the Pi's regular loopback MCP. From Sentinel, the gateway check is also available directly with the following request. Substitute the configured tailnet address.

```sh
curl --fail --silent --show-error -H 'Content-Type: application/json' --data '[{"kind":"health"}]' http://100.64.0.10:18992/catalog/v1
```

For a failed gateway check, inspect `docker compose ps` and `docker compose logs --tail 50 gateway` using the Pi project arguments, then check tailnet routing and the Pi's regular local `/health`. The Sentinel Compose service accepts local history requests while the Pi is unreachable. Both services use Docker's `unless-stopped` restart policy.

For keyed Rami Levy additions, set `GROCERY_SENTINEL_RAMI_CART=1` in both private projects and recreate the gateway first, then Sentinel. Check `ramiCart: true` locally and under `pi` in Sentinel's `/health`. Sentinel lists `add_basket_to_cart` for `rami-levy` and `server_info` reports `readOnly: false`. A real addition requires an idempotency key. After a lost response, send the same request with the same key. The regular Pi MCP owns the cart and the replay journal. Set the flag back to `0` on both projects and recreate them to withdraw write access.

To update, check out the intended revision in both extra projects, change the pinned image in each environment file, then repeat `pull`, `up -d` and the health checks, starting with the gateway. A previous compatible image can be restored with its previous configuration. Use a fresh volume restored from backup when downgrading across an incompatible SQLite migration. To stop the extra services, disable the Sentinel backup timer, then run `docker compose down` with the arguments for each extra project. Keep the named volume and external Shufersal volume by omitting `--volumes`. Production release tags invoke the separate standard Pi workflow.

### Authenticated cutover backend

Use `compose.pi-peer.yaml` with the regular Pi Compose files and `compose.sentinel-peer.yaml` with `compose.sentinel.yaml`. In each project's private environment file, add the values from [the peer example](cutover-peers.env.example). Pin both images and give each rehearsal a separate project, set of ports, and volume. Populate Sentinel SQLite with the preserved user and store-account IDs and grants. An account is available to a caller only when both databases authorize the account actually bound to the Pi adapter.

Each host needs a separate leaf certificate with client and server authentication usage, its private key, and the shared private CA certificate. Put them in that host's peer directory as `cert.pem`, `key.pem`, and `ca.pem`. Put the other host's leaf SHA-256 fingerprint in `peer.sha256`. Use a private directory the container user can read. Keep the CA signing key off the service hosts. The peer listener checks the actual tailnet source and the exact certificate pin. The overlay changes Sentinel from the owner-only pilot to the authenticated peer listener. Enable peer ports for the two hosts only.

Leave `GROCERY_SENTINEL_BACKEND=0` at the current Pi ingress during rehearsal. Exercise the relay with a separate authenticated fixture and test `owner`, `shopper`, `viewer`, a disabled user and a revoked store grant. Verify the published catalog for each, the private peer `/health` using the opposite certificate, central preference isolation, and the user ID on a test cart journal row. Inspect the ordinary Pi and Sentinel health endpoints before and after.

For an agreed cutover, `GROCERY_SENTINEL_BACKEND=1` selects Sentinel at Pi's existing signed-in entry point. Pi verifies the token and passes the verified issuer, subject and, when linking an identity, verified email over the private peer. On Sentinel set `GROCERY_CUTOVER_ISSUER` to the existing verified issuer. Copy the owner email and allowed member roles into the private Sentinel environment through `GROCERY_OWNER_EMAIL` and `GROCERY_OAUTH_USERS`. Keep the Pi roles in sync with this configuration for store access. Prepare the projected users and their store grants before cutover. A member who is absent from the snapshot must be provisioned before signing in.

Configure a separate `GROCERY_MASTER_KEY` on Sentinel for phone numbers and detailed address fields (house number, apartment, floor, entrance and notes). Names, email addresses, cities and streets are readable in SQLite. Treat database and export access as access to those fields. Rewrap any imported encrypted fields for this key before starting the service. Store login sessions and the Pi master key stay on Pi. The private account page continues to use Pi for store logins. Its profile and address controls report an unavailable peer without writing to Pi. The signed-in `/health` checks Sentinel account readiness in this mode.

The switch requires Pi's central write guard and disables its local price tracker. The loopback MCP returns HTTP 503 by default in this mode and retains `/health` for process checks. For an agreed compatibility period, set `GROCERY_SENTINEL_LEGACY_OWNER=1` on Pi with `GROCERY_HTTP` bound to `127.0.0.1`. The loopback keeps the same shared local owner and `GROCERY_READ_ONLY` setting. The two existing trusted tunnels and the SSH/stdio bridge can keep their current endpoint. The public signed-in listener continues to require individual authentication. Applications that require individual attribution use the signed-in route. Follow the separate data-ownership and write-drain procedure.

To withdraw the backend before opening central writes, drain both sides, unlock Pi and return the flag to `0` before recreating the Pi service with its previous pinned configuration. If Sentinel has written central data, follow the reverse-import procedure before reopening Pi's write routes.

#### Hold single-host deployments during cutover

The GitHub Deploy workflow and its automatic rollback use the single-host Compose files. Before changing data ownership, wait for any existing run to finish and put the restricted SSH deploy command behind the gate. On an existing Pi, the following setup updates only the forced command and installs the local gate. The current deploy key and its source restrictions carry over.

```bash
python3 scripts/setup_deploy.py --host <ssh-host> --install-gate-only
```

On Pi as the deployment user, set the mode under the same lock held by the release receiver. The gate rejects single-host requests before the receiver starts. Keep the state directory outside the checkout and leave the lock file in place.

```bash
deploy_state="$HOME/.local/state/grocery-deploy"
flock --exclusive --wait 30 "$deploy_state/lock" sh -c '
  umask 077
  printf "%s\n" cutover > "$1/mode.next" && mv "$1/mode.next" "$1/mode"
' sh "$deploy_state"
```

Verify the held command returns `DEPLOY_BLOCKED`. Keep the mode in `cutover` for coordinated two-host operations. Pin compatible images and the peer overlays on both hosts, verify both private routes and the database guards, and check the ordinary ingress after each change. A rollback to the previous paired images keeps this mode and the peer overlays. After a full return to Pi, verify the reverse import when needed, the Pi database is writable, and the previous single-host ingress and backup job work. Use the same locked command with `single-host` in place of `cutover` to re-enable the GitHub Deploy workflow.

#### Guard the Pi database during cutover

The guard persists in the source SQLite file and applies to existing and new connections. It protects users, identities, grants, preferences, delivery addresses, prices, audit rows, and store account identity and metadata. Existing store accounts can still update connection status, encrypted sessions, and verification fields. Local carts and their journal stay writable. The command supports Grocery schema versions 3 through 10 and rejects incomplete guard state.

For a rehearsal, use a disposable copy. In an agreed cutover, first drain the old ingress and in-flight store operations, stop the old central writers, and take the agreed snapshot. Run the command inside the pinned Grocery image from `/app/server` with the intended SQLite volume. These examples use a rehearsal database.

```bash
node src/db/central-write-guard.js status /data/grocery/rehearsal.db
```

```bash
node src/db/central-write-guard.js lock /data/grocery/rehearsal.db
```

Check `locked: true` on the Pi copy and `locked: false` on the Sentinel copy before opening central writes on Sentinel. Import authorized rows into a migrated destination. A full SQLite backup of a guarded file also carries its triggers. Finish routing or disabling old Pi central writers before opening traffic.

For a return to Pi, first close central writes on Sentinel and preserve its final snapshot. With old writers still drained, unlock the Pi database, run the reverse import if required, verify the result, and only then reopen the Pi routes.

```bash
node src/db/central-write-guard.js unlock /data/grocery/rehearsal.db
```

### Personal account pilot

`compose.sentinel-account.yaml` adds the optional `personal-account` service to a Sentinel project. It shares that project's `sqlite` volume and listens on `127.0.0.1` on a separate port. The base Sentinel service and the Pi owner page use their existing entry points. Use a separate project, environment file and writable SQLite volume for the pilot. The application requires an existing active owner profile and refuses a database with the Pi central write guard.

Register a confidential OIDC client with the exact callback `https://account.example.com/account/callback`. Set the same issuer as the Sentinel project through `GROCERY_CUTOVER_ISSUER`. The code exchange uses `client_secret_post` over TLS. Set the client credentials, account origin and test invitations in the private environment using [the example](sentinel-account.env.example). Keep the Sentinel profile encryption key and any retired keys available through `GROCERY_MASTER_KEY` and `GROCERY_MASTER_KEYS_OLD`. [Pocket ID client setup](https://pocket-id.org/docs/setup/connect-an-app)

Use a TLS reverse proxy on the configured origin that passes the canonical `Host` header and routes to the loopback port. Omit callback query strings from access logs. Invitations are a comma-separated list of verified email addresses for the personal profile. Existing owner and household members use their verified Grocery identity bindings.

```bash
docker compose -p grocery-account-pilot --env-file /path/to/pilot.env \
  -f compose.sentinel.yaml -f compose.sentinel-account.yaml \
  --profile personal-account config -q
```

```bash
docker compose -p grocery-account-pilot --env-file /path/to/pilot.env \
  -f compose.sentinel.yaml -f compose.sentinel-account.yaml \
  --profile personal-account up -d --no-deps personal-account
```

The [local stand](../server/README.md#personal-account-stand) starts its own TLS listener and fixture issuer. Use it to verify the flow with synthetic users before configuring a hosted pilot.

### Public registration

Deploy the matching Pocket ID passkey-handoff build and the mail relay that supports HTML and plain text before switching on enrollment. On the issuer, set `GROCERY_ENROLLMENT_CLIENT_ID` to the dedicated confidential Grocery client with its one HTTPS account callback, enabled PKCE and a single enrollment group. The broker requires the issuer to acknowledge marked enrollment codes. Confirm the full browser path with both email options on a test issuer first.

Before upgrading to schema 10, pause writes and make consistent copies of the SQLite journal and adapter volumes. Keep the original volumes for rollback until the upgraded service accepts writes. Migrate a separate copy and verify the central write guard, store account IDs, cart quantities, journal and pending reconciliations before admitting client traffic. The previous guard rejects schema 10. After live writes begin, retain the current database and adapter volumes together and recover with a schema-10-compatible image. Reverting only the journal or only the cart can lose pending reconciliation state. See [Rami Levy cart recovery](../server/README.md#reconciling-an-unknown-rami-levy-write).

To halt new registration, close enrollment while preserving sign-in.

Start with `GROCERY_PUBLIC_REGISTRATION=0` on the account and Sentinel peer services and `GROCERY_PUBLIC_ENROLLMENT=0` on the account service. Use `GROCERY_STORE_ACCOUNT_ROUTING=1` and matching Grocery images on Pi and Sentinel. The first flag lets previously enrolled identities use the account page and MCP. The second opens enrollment and permits an unfinished enrollment callback to create a Grocery profile. Pocket ID open signup stays disabled. [Environment example](sentinel-account.env.example)

**Private provisioner.** Add `compose.sentinel-registration.yaml` to the Sentinel account project and enable the `registration` and `personal-account` profiles. The provisioner exposes the single enrollment method on a mode-0600 Unix socket. The personal account service mounts the socket volume read-only. Grocery confirms the email before sending its enrollment proof. The provisioner checks the proof and expected email hash against read-only central SQLite. Its separate journal records the original subject and an unpredictable Pocket ID username before the first upstream call. A later confirmed attempt can recover only that account after the code lifetime has passed. Back up the journal as private state together with the central snapshot. Keep only the provisioner on its journal volume.

Store an expiring Pocket ID admin API key in the file specified by `GROCERY_REGISTRATION_POCKET_ID_KEY_FILE`. The file becomes a Compose secret mounted only in `registration-provisioner`. Give the container user (UID 1000) read access while keeping the file private. The pinned Pocket ID key inherits administrator rights. Configure a dedicated `GROCERY_REGISTRATION_POCKET_ID_GROUP` for newly enrolled users and review the issuer-wide client and default claim policies. The broker supplies that group and checks the result before issuing an enrollment code. [Pocket ID key DTO](https://github.com/fr0stnk/pocket-id/blob/fr0stnk/v2.19.3-cimd1/backend/internal/apikey/dto.go)

**Enrollment maintenance.** The registration profile also starts `registration-maintenance`. It runs without a network interface, writes Sentinel SQLite and uses the provisioner's mode-0600 Unix socket. It does not mount mail, Pocket ID or ingress secrets. Keep it and the provisioner running when only new enrollments are closed. Use matching images and set `GROCERY_CUTOVER_ISSUER` to the same issuer as the account and MCP. Stop maintenance before restoring databases or issuer state. Restore the central SQLite database, provisioner journal and Pocket ID state from a coordinated recovery point, then verify the bindings before restarting maintenance. Migration 8 uses the existing Pi central-write guard.

The worker clears expired transient email and code data. The first confirmation fixes the expiration used for retention. Older rows use their recorded expiration until the first retry records it. New requests and confirmations preserve that expiration and stop before another enrollment window would overlap cleanup. Maintenance claims expired attempts 20 hours after that fixed expiration and reports unresolved attempts after 24 hours through `registration_cleanup_overdue`.

Use the paired SQLite-backed Pocket ID build with `POST /api/users/expire-grocery-enrollment` before opening enrollment. Only the private administrator upstream serves the operation. The public Pocket ID nginx include returns 404 for it. The issuer verifies the exact account marker, verified email digest, sole group and absence of passkeys in the same write transaction as deletion. Older issuers or conflicting evidence leave the account intact and trigger reconciliation retries. After a lost response, a 404 from the exact user lookup completes reconciliation without sending deletion again. Leave conflicting accounts intact while investigating.

**Private admin route.** `GROCERY_REGISTRATION_POCKET_ID_ADMIN` takes an explicit HTTP loopback origin with a port. Use the existing Pocket ID loopback listener for a colocated broker. With Sentinel and Pocket ID on separate hosts, terminate an authenticated SSH local forward on Sentinel loopback and forward to the Pi's loopback Pocket ID listener. Pin the Pi host key and use a dedicated private route and forwarding credential limited to the target port. The browser issuer continues to use the public HTTPS front door. The Pocket ID public Nginx vhost strips `X-API-KEY` before forwarding.

```bash
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:19094:127.0.0.1:1411 pocket-id-peer
```

**Ingress.** Install the source-controlled [Pocket ID vhost and includes](nginx/pocket-id.conf.example) with the pinned SHA image from the body-only branch. The vhost is the default handler on a dedicated listener. Use a separate bind address or a layer-4 TLS SNI router that forwards the Pocket ID domain to this dedicated listener without inspecting HTTP URLs. Keep the equivalent boundary at every HTTP proxy before Pocket ID. Nginx's native error logger can append the original request line; the dedicated vhost uses the safe structured outcome log for status and upstream diagnostics. No path, query, header or body is emitted there. Verify the default vhost and malformed-request behavior on the intended ingress. [Nginx request error logging](https://nginx.org/en/docs/dev/development_guide.html#logging)

Install [Grocery's log map](nginx/grocery-registration-log.conf) at HTTP scope. Define `upstream grocery_personal_account` with the local end of the authenticated forward to the account listener on Sentinel's loopback. Install the [Grocery locations](nginx/grocery-registration-locations.conf) and [upstream include](nginx/grocery-registration-upstream.conf). They cover the exact login and callback paths as well as registration, ahead of the generic account prefix. The Shufersal credential route keeps its own exact match. The first trusted HTTP ingress overwrites `X-Grocery-Client-IP` with its observed peer, discards forwarding chains on these routes and rejects registration bodies over 4 KiB. Generate an independent ingress secret with `openssl rand -hex 32`. Put `proxy_set_header X-Grocery-Ingress "<secret>";` in the private Nginx include at `/etc/nginx/private/grocery-registration-ingress.conf`. Put the same value in the Sentinel file referenced by `GROCERY_REGISTRATION_INGRESS_KEY_FILE`. Keep both files out of the checkout and never dump the resolved Nginx configuration into shared logs. The account listener requires that key and one valid observed address from its loopback peer. `GROCERY_REGISTRATION_TRUST_PROXY=0` is for direct local fixtures. Publish only the ingress, with the private forward reachable solely by the designated Nginx service.

On a shared address, the [SNI example](nginx/grocery-sni.conf.example) uses separate loopback TLS listeners for Grocery, Pocket ID and existing sites. Keep their certificates, routes and defaults. Set `listen 127.0.0.1:<port> ssl proxy_protocol`, `set_real_ip_from 127.0.0.1` and `real_ip_header proxy_protocol` on all receiving listeners in this layout. Where a different stream peer address is necessary, configure that exact peer and isolate the receiving ports. Keep the Grocery and Pocket listeners as safe defaults for parse errors before location selection. At each HTTP hop that parses callbacks use fixed route/status/timing fields and discard native request-line errors. The layer-4 proxy cannot see OAuth queries. Keep port 80 and the ACME challenge route in place. Validate the complete rendered configuration with `nginx -t` and rehearse every existing SNI name, default routing, client address, CIMD, passkey login, MCP and tunnels while enrollment is closed. Keep an immediately usable copy of the previous ingress configuration. To undo the SNI handoff, validate and reload that configuration with its original TLS binds.

The new Pocket ID exchanges codes in the JSON body at `POST /api/one-time-access-token`. Newly generated links keep the code in the browser fragment, and actor state uses a keyed identifier. Old exchange paths and `/lc/<code>` links give 410. Codes issued by the previous actor format must be allowed to expire or reissued after switching. Keep the proxy rejection in place during rollback. Stop enrollment before changing issuer images, tell operators to reissue outstanding codes and pair browser assets with the matching issuer API. Ordinary passkey login and the CIMD configuration continue to use their existing routes.

**Mail.** Supply a private HTTPS relay through `GROCERY_REGISTRATION_MAIL_URL`. The app sends JSON fields `from`, `to`, `subject` and `text` with `GROCERY_REGISTRATION_MAIL_TOKEN`. Use a fixed verified `GROCERY_REGISTRATION_MAIL_FROM`. Suppress body and credential logging at the relay. Use the [standalone SES relay](#private-ses-mail-relay) for a shared Sentinel endpoint with a mounted Grocery token and a dedicated trust file. Generate `GROCERY_REGISTRATION_HASH_KEY` with `openssl rand -base64 32` and supply the same value to the cabinet and provisioner. Preserve that key with the service secrets. Check the account service log for `registration_mail_failure` when verification messages do not arrive. `relay_http_error` includes the relay HTTP status. `transport_error` means the service did not obtain a response status. Both outcomes keep the request's 15-minute window and shared mail budget so a connection failure cannot trigger duplicate delivery attempts. The event omits recipient, code, request body and relay response body.

Before enabling enrollment, reproduce the full enrollment with synthetic mail and both pinned images, verify ordinary sign-in and CIMD, and inspect the fixed log outcomes on success, rejection, rate limiting and upstream failure. Capture a coordinated, authenticated encrypted recovery set with central SQLite, the provisioner SQLite journal, Pocket ID's full state, and the original Grocery registration HMAC, Grocery vault and Pocket ID encryption keys. Retain the required service configuration, restricted credentials and certificate material in an approved secrets store alongside the recovery manifest. Close enrollment and drain the account and broker before snapshotting. During the recovery window quiesce the remaining SQLite and Pocket ID writers at the same boundary. Use SQLite Online Backup for the databases and preserve the complete Pocket ID state with the issuer stopped and its volumes still mounted. Record image pins and recovery checksums. Rehearse on separate volumes with networking isolated from production and verify one matching stored issuer subject and broker entry can still sign in with its passkey. Migration 7 protects CAPTCHA tables under the Pi central-write guard.

After launch, the first rollback is to set only `GROCERY_PUBLIC_ENROLLMENT=0` and recreate the account service. Leave `GROCERY_PUBLIC_REGISTRATION=1` on the account and Sentinel peer services. Verify enrollment routes return 404, a stale callback cannot create a profile, and existing passkeys and store grants still work. Keep live data and keys. A destructive downgrade or state restore needs a separate coordinated recovery, including preserving any profiles created since the recovery point. [Isolated acceptance](../server/README.md#public-registration)

### Private SES mail relay

Use `compose.sentinel-mail-relay.yaml` as a separate project on Sentinel. Pin the GHCR image by digest. Set the sender identity domain and `MAIL_RELAY_SES_REGION=us-east-1` to match the verified SES identity. The service uses host networking and binds exclusively to IPv4 loopback on port `19465`. It connects to the regional SES API over TLS on port `443`. [Example environment](sentinel-mail-relay.env.example) · [Relay contract and secret schemas](../mail-relay/README.md)

Prepare the SES identity and dedicated, send-only IAM credential using the personal AWS profile `personal`. Verify the account ID and Region when issuing the credential. The profile, its disk files and unrelated AWS environment variables stay out of the relay. Its Compose secret containing `accessKeyId`, `secretAccessKey` and optional `sessionToken` is mounted only in the relay container. Scope `ses:SendEmail` to the verified domain identity ARN and one `ses:FromAddress` value for each approved sender. Confirm production access before delivering to unverified recipients. [SES production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html) · [SES sending conditions](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ses.html)

Create one random Bearer token per consumer, for example with `openssl rand -hex 32`. Put the token and sender in the relay's private client file. Give each caller only its own token. Use host files readable by container UID 1000 and avoid writing secrets to the environment or Docker command line. Provide the relay with a trusted certificate or one issued by a dedicated CA. For `https://127.0.0.1:19465/send`, the certificate needs an IP SAN of `127.0.0.1`. Install only the CA or trusted certificate at the caller. Grocery validates the chain and hostname for this connection separately from browser OIDC.

Validate and start the relay when the deployment is authorized.

```bash
docker compose -p grocery-mail-relay --env-file /path/to/mail-relay.env -f compose.sentinel-mail-relay.yaml config -q
```

```bash
docker compose -p grocery-mail-relay --env-file /path/to/mail-relay.env -f compose.sentinel-mail-relay.yaml up -d
```

For Grocery, add `compose.sentinel-registration-mail.yaml` to its personal account project. Set `GROCERY_REGISTRATION_MAIL_URL=https://127.0.0.1:19465/send`, `GROCERY_REGISTRATION_MAIL_FROM` to the Grocery client entry, and `GROCERY_REGISTRATION_MAIL_TOKEN_FILE` and `GROCERY_REGISTRATION_MAIL_CA_FILE` to private host paths. The overlay mounts only the Grocery token and relay trust file. The prior inline token remains supported for deployments without this overlay.

For another service on Sentinel, configure its own token and approved sender while leaving the listener on loopback. For a service on a separate host, tunnel its loopback port to the relay via restricted SSH access and the pinned Sentinel SSH host key. Restrict the dedicated key to the target port. The client still uses HTTPS and checks the relay certificate.

```bash
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:19465:127.0.0.1:19465 sentinel-mail-peer
```

Each request log has a fixed status and monotonic elapsed time. The Compose driver keeps three files capped at 2 MiB each. SES acceptance is distinct from delivery. During a failure, inspect the outcome code and the independent SES delivery status before retrying a request with an unknown outcome.

### Store account routing

Start with the [isolated routing stand](../server/README.md#store-account-routing-stand). For a paired test deployment, pin both Grocery images to the same SHA and enable `GROCERY_STORE_ACCOUNT_ROUTING=1` in both peer overlays. Use separate test ports and volumes. Pi runs with `GROCERY_SENTINEL_BACKEND=1`, the central write guard and its own master key. If you are testing invited MCP users, give Sentinel the same invitation list and issuer as the personal account service. A browser-created profile retains its verified binding and starts with zero grants.

Sentinel stores one choice per user and store, and remains the source of grants. Pi confirms the exact binding before using its local session. Per-account state is under `<Pi grocery.db path>.store-accounts/`. `GROCERY_ACCOUNT_ADAPTER_LIMIT` on Pi accepts 1–4 additional idle or active adapters, with a default of 2. Existing adapters are outside that pool. Keep the per-account directory with the Pi data volume. Sentinel's SQLite backup includes user selections. Store sessions, working files, carts and execution journals are stored on Pi.

Take consistent snapshots of both databases before changing images. Migration 4 adds selections and routed journal attribution while preserving the existing Pi guard. Keep the [single-host deploy gate](#hold-single-host-deployments-during-cutover) on hold. For a rollback to a schema-3 image, drain the route and restore a compatible pre-upgrade snapshot or rehearse transferring later changes to a schema-3 database before restoring the prior paired images. Verify the Pi guard, the legacy owner path and the central data before restoring access. A v3 image cannot use an in-place v4 database with the existing guard.

### Personal Shufersal pilot

Use the [isolated two-account stand](../server/README.md#personal-shufersal-stand) first. For a paired pilot, use separate test projects, volumes, ports and a test HTTPS origin. On Pi use `compose.pi-peer.yaml`, set `GROCERY_PERSONAL_SHUFERSAL=1`, set `GROCERY_PERSONAL_ACCOUNT_ORIGIN` to the pilot HTTPS origin and reserve a loopback port using `GROCERY_SHUFERSAL_LOGIN_PORT`. Use `compose.sentinel.yaml`, `compose.sentinel-peer.yaml`, `compose.sentinel-account.yaml` and `compose.sentinel-shufersal.yaml` together on Sentinel. Enable store account routing on both peers and start Sentinel's `personal-account` profile. The peer and account services on Sentinel use the same test SQLite volume and readonly peer certificates.

Terminate that pilot origin's TLS on Pi. Route the exact `/account/shufersal/credentials` path to the Pi login listener. Route `/account` and the rest of `/account/` through an authenticated private forward to Sentinel's loopback account service. Match the two upstream ports and preserve the HTTPS Host header. Disable request-body buffering and access logs on the credential path. Use proxy log formats that omit bodies and credential headers. [Example Pi route](shufersal-pilot.nginx.conf.example)

Pi seals the active session in its separate account database and uses `/tmp` for candidate and live adapter cookies. Keep `/tmp` on tmpfs with the existing Pi Compose settings. Both peers close expired permits. Restarting the personal account process invalidates outstanding browser permits. The portal expects a single account process per pilot origin and database.

Take paired compatible snapshots before migration 5. Restoring a schema-4 image requires a compatible snapshot or a verified transfer of later changes into a schema-4 database. Keep account directories, the Pi central guard and the [single-host deploy hold](#hold-single-host-deployments-during-cutover) in place for a paired rollback.

### Shared store accounts

Start from the [paired store account routing setup](#store-account-routing) and run the `personal-account` profile with `GROCERY_STORE_ACCOUNT_ROUTING=1`. The account service and Sentinel MCP read the same central SQLite volume. Access changes and selections use the existing `store_access` and `store_account_selections` tables. Keep paired snapshots of the central and Pi databases for a rollback. The [acceptance fixture](../server/README.md#sharing-store-accounts) creates its own profiles, grants, account directories and carts.

### Selected account status links

The personal Shufersal pilot uses the same HTTPS origin for first-connection links. Route `/account/connect/shufersal` and `/account/login` to Sentinel under the existing `/account/` location. The credential form still posts to the separate Pi endpoint. [Shufersal pilot routing](#personal-shufersal-pilot)

Use matching Pi and Sentinel images and set `GROCERY_PERSONAL_ACCOUNT_ORIGIN` to the same HTTPS origin for the Sentinel peer and the personal account service. The peer uses that origin for `account_status` actions. The account service handles `/account/store/<store_account_id>` under the existing `/account/` proxy route and restores the requested path after its existing OIDC callback. Pi checks session state and expiry from its local account data over the private peer. For a paired rollback, restore the previous image pins on both hosts. This stage uses the existing schema. [Status codes and isolated acceptance](../server/README.md#selected-account-status)

### Sentinel backup and restore

The backup container uses the [SQLite Online Backup API](https://sqlite.org/backup.html) against the running WAL database. Plaintext snapshot files are transient in the container's tmpfs. Each snapshot passes SQLite integrity and foreign-key checks and leaves the container as AES-256-GCM ciphertext plus a SHA-256 file. The destination stores both together. Retention applies to completed archive pairs. Use a dedicated remote directory and a single timer per directory.

Prepare a private staging directory owned by UID 1000 and a 32-byte hex key file readable only by UID 1000. Keep a recovery copy of the key in a different trusted location from the encrypted archives. Use a dedicated key for this deployment and retain earlier keys while their backups are in retention.

```sh
sudo install -d -m 0700 /var/lib/grocery-sentinel
sudo install -d -m 0700 -o 1000 -g 1000 /var/lib/grocery-sentinel/backup
sudo sh -c 'umask 077; set -C; openssl rand -hex 32 > /var/lib/grocery-sentinel/backup.key'
sudo chown 1000:1000 /var/lib/grocery-sentinel/backup.key
```

On the off-host SFTP service, provision a private directory and a dedicated key-based account with list, upload, download, rename and delete permissions in that directory. Set a private SSH client config with a pinned verified host key, dedicated identity, and `IdentitiesOnly yes`. Use `sentinel-backup.env.example` for `/etc/grocery-sentinel/backup.env`. Match `GROCERY_BACKUP_DIR` to the Compose configuration. Install the example service and timer in `/etc/systemd/system`. Update the unit's checkout path if needed, then load the systemd units and run an initial backup.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now grocery-sentinel-backup.timer
sudo systemctl start grocery-sentinel-backup.service
sudo systemctl status grocery-sentinel-backup.service --no-pager
```

Rehearse a restore with a different Compose project and loopback port and an empty staging directory owned by UID 1000. Use the same image and encryption key as the snapshot. Before starting that project's MCP, load the backup environment in a private shell, set `GROCERY_SENTINEL_PROJECT`, `GROCERY_SENTINEL_ENV` and `GROCERY_BACKUP_DIR` to the restore project's values, then run the restore. It downloads from SFTP, checks SHA-256, verifies GCM authentication and SQLite, and refuses to replace an existing database. The restore prints the migration versions and the number of price rows. Start the restore project's MCP and compare those values and a known `price_history` query against the snapshot. Remove the extra test service with `down` when finished.

```sh
./scripts/sentinel-backup.sh restore "$ARCHIVE_NAME"
```
