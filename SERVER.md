# AloKimo realtime server

This service handles random matchmaking and WebRTC signaling. Supabase remains responsible for login and user profiles; audio itself travels peer-to-peer through WebRTC.

## Environment variables

- `PORT`: supplied by the hosting provider (defaults to 3000)
- `SUPABASE_URL`: Supabase project URL
- `SUPABASE_ANON_KEY`: Supabase publishable/anon key (never use service_role here)
- `FRONTEND_ORIGIN`: comma-separated frontend origins, e.g. `https://example.vercel.app`

## Run locally

```bash
npm install
cp .env.example .env
npm start
```

Set the environment variables in your host dashboard; do not commit real credentials.

## Socket events

Client authentication: connect with `auth: { token: supabaseAccessToken }`.

- Client `queue:join`; server `queue:waiting` or `match:found`
- Client `queue:leave`; server `queue:left`
- Client `match:next`; server `match:ended` to the previous partner and a new queue attempt for the caller
- Client `match:end`; server `match:ended` to the partner
- Client `rtc:signal`; server relays validated offer/answer/ICE messages to the matched peer

The queue and active matches are held in memory. Deploy exactly one server instance for this first version. Multiple instances require a shared queue/match store and Socket.IO adapter.
