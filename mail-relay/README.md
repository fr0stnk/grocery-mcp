# Private mail relay

This relay gives applications on one host a private HTTPS endpoint for transactional mail. It listens on `127.0.0.1:19465` by default. Each Bearer token identifies one permitted sender on the configured domain. The relay uses the Amazon SES v2 `SendEmail` API against the configured regional HTTPS endpoint on port 443. `us-east-1` is the default. [SES v2 SendEmail](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html) · [Regional endpoints](https://docs.aws.amazon.com/general/latest/gr/ses.html)

## Request contract

Authenticated callers may include a nonempty `html` string in addition to the required `text`. SES receives the two UTF-8 parts in one message. The 16 KiB request limit and the existing per-client sender rules apply to both formats. The relay records outcomes without logging either body.

Send `POST /send` with `Content-Type: application/json`, a Bearer token, and a JSON object with exactly four strings.

```json
{
  "from": "grocery@example.test",
  "to": "recipient@example.test",
  "subject": "Confirm your address",
  "text": "Your one-time code is in this plain-text message."
}
```

The relay accepts one mailbox as `to` and an exact `from` match for the authenticated token. The request body is limited to 16 KiB, the subject to 512 UTF-8 bytes and the text to 12 KiB. At most eight authenticated requests are processed concurrently. Body read and SES send have separate deadlines of 1.5 and 5 seconds.

| HTTP | Meaning |
| --- | --- |
| 202 | SES acknowledged acceptance. Final delivery is asynchronous. |
| 400, 413, 415 | Invalid message, body too large, or unsupported content type. |
| 401, 403 | Missing or invalid token, or sender mismatch. |
| 408 | Request body did not arrive before the deadline. |
| 502 | SES rejected the message. |
| 503 | Relay is at capacity, or SES did not confirm acceptance. |
| 504 | Upstream timeout. The acceptance outcome may be unknown. |

The relay sends once per accepted request. There is no queue, auto-retry, redirect following, recipient expansion or wildcard sender. Repeating a timed-out request can result in a duplicate email. Logs contain UTC time, HTTP status, a fixed outcome code and elapsed milliseconds. They omit message contents, addresses, authorization headers and upstream response text.

## Secret files

Compose mounts the four files into the relay. The process opens the files at startup. Keep them outside the checkout and readable only by the service account. Restart the relay after replacing a secret.

| File | Content |
| --- | --- |
| Clients | A JSON object keyed by service name. Each entry contains an exact `from` mailbox and a unique `token` of 32–128 URL-safe characters. |
| SES credentials | A JSON object with the dedicated IAM `accessKeyId` and `secretAccessKey`, plus `sessionToken` for temporary credentials. |
| TLS certificate | PEM certificate chain valid for the name or IP used by clients. Include IP SAN `127.0.0.1` for the default URL. |
| TLS key | PEM private key for the relay certificate. |

The SES credential must come from the personal AWS account. Use only its `personal` profile when preparing the credential and identity. The relay uses explicit credentials from the file at runtime. It does not mount AWS profiles or resolve the SDK default credential chain. Grant the credential only `ses:SendEmail` on the intended domain identity in the deployment Region, further narrowed by the allowed `ses:FromAddress` values. [SES IAM actions and condition keys](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ses.html)

For another service, add its own token and one sender, add that sender to the IAM constraint and let the service trust the relay certificate. A service on a different host can connect through an authenticated private SSH forward ending at Sentinel loopback. Keep the listener off public interfaces. [Deployment instructions](../deploy/README.md#private-ses-mail-relay)

## Tests and image

```bash
npm ci
npm run coverage
```

Tests use real HTTPS on a temporary loopback port and a mock AWS SDK transport. The mock sees the signed SES request, so no AWS calls or real email delivery are needed. GitHub CI builds and publishes the standalone image for `linux/amd64` and `linux/arm64` with SHA tags.
