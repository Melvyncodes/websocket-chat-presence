# Relay Chat

Relay Chat is a room-based WebSocket chat server with a responsive browser client. Open two browser tabs, join the same room under different guest names, and watch messages, typing indicators, and the online roster update live.

Use it as a lightweight shared room for a study group, game lobby, or event discussion. The project demonstrates how to handle a live connection, distinguish presence from durable history, and recover from an interrupted send. See the [comparison with 12 chat projects](docs/comparison.md) for the sources and design decisions.

## Run locally

For a quick demo, install Node.js 24 or later and run:

```sh
npm ci
npm start
```

Open [http://localhost:3000](http://localhost:3000). Demo mode needs no database and keeps the latest 50 messages per room in memory for the life of the process.

For PostgreSQL and Redis, run the full stack with Docker Compose:

```sh
docker compose up --build
```

Open the same address. Compose keeps message history on a named PostgreSQL volume and keeps both data services off the host network. Run `docker compose down` to stop the stack. The history volume survives a normal shutdown.

For a Node process outside Docker, copy `.env.example` to `.env` and set both `DATABASE_URL` and `REDIS_URL`. The server creates its PostgreSQL table and index on startup.

## How it works

| Component | Role |
| --- | --- |
| Browser client | Joins a room with a guest name, renders messages as text, shows who is online and typing, and reconnects with backoff after a network drop. |
| Node.js and `ws` | Handle same-origin WebSocket upgrades, validate events, and broadcast to sockets in the selected room. The server queues each room’s joins and writes to keep history and live events in order. |
| PostgreSQL | Stores messages before broadcast. Each join loads the latest 50 messages in chronological order. Older rows remain in the database. |
| Redis | Tracks online connections with 45-second leases. The server refreshes leases during its 15-second heartbeat and removes a connection when it leaves. After an abrupt server exit, abandoned leases expire. |

The rooms are `general`, `build-log`, and `off-topic`. Each browser connection has its own guest identity. Guests may pick the same display name. The app is designed for a single server process. Its room broadcasts and typing state are local to that process.

## WebSocket protocol

Connect to `/ws` with the page’s origin. Payloads are UTF-8 JSON.

| Direction | Event | Payload and behavior |
| --- | --- | --- |
| Client → server | `join` | `room`, `name`. Send first, within five seconds. |
| Server → client | `joined` | `self`, `history`, `members`, `typing`. Initial room snapshot. |
| Client → server | `message` | `text` (up to 1,000 characters after trimming) and an optional version 4 UUID `id`. Use the same ID to retry an unconfirmed send. |
| Server → client | `message` | `message`, `senderId`. Delivered to the room, including the sender. |
| Server → client | `accepted` | `id`. Confirms storage or a previously stored ID. The browser retains its draft until confirmation or until it finds that ID in reloaded history. Demo mode deduplicates within retained history. |
| Client → server | `typing` | Boolean `active`. A typing indicator expires after four seconds without an update. |
| Server → client | `typing` | `member`, `active`. |
| Server → client | `presence` | `members`. Current room roster. |
| Server → client | `error` | Human-readable `message`. |

To switch rooms, open a new WebSocket and join the new room. Each history item includes `id`, `room`, `author`, `text`, and `createdAt`. A member has an `id` and `name`. Server ping/pong frames detect dead sockets. The app limits each connection to 20 incoming events per five seconds and caps each frame payload at 8 KiB.

## Tests

```sh
npm test
```

The suite opens real WebSocket connections to the server and exercises upgrades, presence, typing, chat delivery, validation, room isolation, and history. Set `TEST_DATABASE_URL` and `TEST_REDIS_URL` to run the persistent-storage test against dedicated test services. The GitHub Actions workflow provisions both services and checks that a message survives a server restart.

## Deploy

The app can run as a single Docker web service behind HTTPS. Set `APP_ORIGIN` to the exact public origin, such as `https://your-chat.example.com`, with no path or trailing slash. The container listens on `0.0.0.0` and uses the platform’s `PORT` when provided. Configure `DATABASE_URL` and `REDIS_URL` as service secrets to enable persistent mode. `GET /healthz` checks that the HTTP process is responding.

[Render’s free web service](https://render.com/docs/free) can run a memory-mode demo. For persistent hosting, link PostgreSQL and Redis services that fit your usage. Render’s own free PostgreSQL databases expire after 30 days. A public deployment creates shared guest rooms with no account system or moderation.
