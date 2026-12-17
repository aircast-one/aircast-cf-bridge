# aircast-share

Public share links for Aircast cameras, hosted by Aircast on Cloudflare.

A device with public sharing on publishes each camera here over WHIP, signed in with its Aircast cloud token. The Worker publishes it to Aircast's Cloudflare Realtime app and remembers the live session. A share link opens a browser player that pulls that track through the same app, so viewers need no login or VPN, and the links keep working while aircast-api is down.

| Route | Who | What |
|---|---|---|
| `GET /key` | device token | The device's own key for signing share links |
| `POST /whip/:camera` | device token | Publish a camera (WHIP) |
| `DELETE /whip/:camera/:session` | device token | Stop publishing |
| `GET /watch/:device/:camera?exp&sig` | signed link | Player page |
| `POST /whep/:device/:camera?exp&sig` | signed link | Viewer WHEP pull |

Device tokens are aircast-api access tokens (`aud` `aircast-sfu`, scope `sfu:publish`), checked offline against the issuer's JWKS. A link's signature is `HMAC-SHA256(deviceKey, camera + "\n" + exp)`, where `deviceKey = HMAC-SHA256(SIGN_KEY, "device\n" + deviceID)`.

## Environments

| | Domain | Issuer |
|---|---|---|
| `dev` | share.dev.aircast.one | https://api.dev.aircast.one |
| `production` | share.aircast.one | https://api.aircast.one |

Each environment has its own Realtime app, KV namespace and the Worker secrets `REALTIME_APP_SECRET` and `SIGN_KEY`.

Pushing to `master` deploys `dev`. Run the Deploy workflow with `production` to deploy production. Both need the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

## Develop

```bash
npm ci
npm test
```
