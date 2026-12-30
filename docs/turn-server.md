# TURN server: ready, off until there is an account

## What it is for

STUN lets two browsers find each other and connect directly. That is impossible on some networks (offices, schools, some mobile
carriers, VPNs). There, a TURN server passes the audio and video between them. Without one those calls do not connect; since 0.1.9
the person sees a message suggesting another network instead of a black tile.

## State

The provider is Cloudflare Realtime TURN (decided 2026-12-29). The code is in place and **off**: it needs a Cloudflare account
that NestWorks pays for, which does not exist yet. The server logs `> TURN relay: off` or `on` when it starts.

## How to turn it on

1. In Cloudflare, open Realtime > TURN Server and create a key. The secret is shown only once.
2. In the `meets` app on DigitalOcean, set `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` (encrypted). Both are needed.
3. After the restart, check that the log says `> TURN relay: on`.
4. Test a call between two different networks, one of them on mobile data. In `chrome://webrtc-internals`, `iceServers` must list
   `turn.cloudflare.com`.

To turn it off, remove either variable.

## Cost

According to Cloudflare's documentation (read 2026-12-29), the first 1,000 GB are free and then it costs 0.05 USD per GB sent by the relay. Only calls
that cannot connect directly use it. The pages read do not mention a spending cap or say whether a card is needed: check both when creating the account.

## How it works

`turn-servers.js` asks Cloudflare for credentials when a participant is admitted to a room, never before. They are personal and last
6 hours. The key never reaches the browser. If Cloudflare does not answer within 3 seconds, the person joins without the relay.
