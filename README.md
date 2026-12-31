# aircast-share

Public share links for Aircast cameras, hosted by Aircast on Cloudflare.

A device publishes a camera here over WHIP while the camera has a share link, signed in with its Aircast cloud token. The Worker publishes it to Aircast's Cloudflare Realtime app and remembers the live session. A share link opens a browser player that pulls that track through the same app, so viewers need no login or VPN, and the links keep working while aircast-api is down.

| Route | Who | What |
|---|---|---|
| `GET /key` | device token | The device's own key for signing share links |
| `POST /whip/:camera` | device token | Publish a camera (WHIP) |
| `DELETE /whip/:camera/:session` | device token | Stop publishing |
| `DELETE /links/:camera/:exp` | device token | Turn a link off: new viewers are refused and everyone watching is cut off within seconds, retrying until it worked |
| `GET /cloudflare/connected?code&state` | nobody | Where Cloudflare returns after somebody connects their account in the `@aircast/cloudflare` extension; sends the browser on to the drone named in `state`, on a private address only |
| `GET /watch/:device/:camera?exp&sig` | signed link | Player page |
| `POST /whep/:device/:camera?exp&sig` | signed link | Viewer WHEP pull |

Device tokens are aircast-api access tokens (`aud` `aircast-sfu`, scope `sfu:publish`), checked offline against the issuer's JWKS. A link's signature is `HMAC-SHA256(deviceKey, camera + "\n" + exp)`, where `deviceKey = HMAC-SHA256(SIGN_KEY, "device\n" + deviceID)`.

The player starts by holding 100 ms of video. When the video freezes twice within 5 seconds it holds 50 ms more, up to 250 ms. After 10 smooth seconds it holds 50 ms less again, down to 100 ms. When holding less made the video freeze, it waits twice as long before it tries again, up to 80 seconds.

Each link that was watched or turned off has its own `ShareLink` Durable Object. It remembers the link's viewers, so turning the link off, or the link ending, closes their tracks in Realtime. It deletes itself when the link ends.

## In a customer's own account

The `@aircast/cloudflare` extension installs this Worker in the drone owner's Cloudflare account with `DRONE_ID` and `DRONE_KEY`. With `DRONE_KEY` set, that key is the only device token it takes and `ISSUER` is not used.

## Environments

| | Domain | Issuer |
|---|---|---|
| `dev` | share.dev.aircast.one | https://api.dev.aircast.one |
| `production` | share.aircast.one | https://api.aircast.one |

`wrangler deploy` creates the Durable Object class by itself. Each environment has its own Realtime app, KV namespace and the Worker secrets `REALTIME_APP_SECRET` and `SIGN_KEY`.

Pushing to `master` deploys `dev`. Run the Deploy workflow with `production` to deploy production. Both need the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

## Develop

```bash
npm ci
npm test
```

`test/links.test.mjs` runs the built Worker in workerd with a pretend Cloudflare Realtime.
