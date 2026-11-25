# telegram-invite-links-cleaner-bot

A bot that keeps a clean base of links: send or forward it messages, and it keeps exactly one
bot message per unique link and deletes everything else. Supports multiple users (each chat has
its own link base).

## Setup

1. Copy `.env.example` to `.env.local` (Bun loads it automatically — never commit it).
2. Get a bot token from **@BotFather** and fill in `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME`.
3. Keep `DATABASE_URL="file:./data/bot.db"` — a local SQLite file, no database server needed.
4. Install and run (requires [Bun](https://bun.sh/)):

```bash
bun install      # also generates the Prisma client
bun start        # applies pending migrations, then starts (or: bun dev)
bun test         # unit + SQLite integration tests
bun run typecheck
```

Database: SQLite through Prisma 7 (`prisma/schema.prisma`). After changing the schema run
`bun run db:migrate` to create a migration; `bun start` applies pending migrations.

Restart the process after changing `.env.local`.

## How it works

Send the bot `https://example.com` → it deletes your message and posts `https://example.com`.
Send the same link again → your message is deleted, nothing is posted. Send `Hello` → deleted.
Send a message containing several links → each new link is posted as its own message.

- Links are read from Telegram's own link detection: plain links, links in **captions** of
  photos/videos/files, and links **hidden behind words** all count.
- `https://`, `www.`, trailing slashes and trailing punctuation don't create duplicates.
  `t.me/joinchat/X` and `t.me/+X` are the same invite; `telegram.me` = `t.me`; usernames are
  case-insensitive.
- Your original message is deleted **only after** its new links were posted. If posting fails,
  the original is kept so nothing is lost.
- `/commands` are never deleted.
- `ONLY_JOIN_LINKS=true` keeps only Telegram join links (`t.me/+…`, `t.me/joinchat/…`,
  `t.me/addlist/…`, `t.me/<username>`; a post link `t.me/chan/123` is kept as `t.me/chan`).

### Groups

Private chats are always cleaned. A group is cleaned **only** if its id is in `CLEAN_GROUP_IDS`
(the bot deletes every non-link message there, so this is opt-in). The bot must be an admin with
"delete messages" rights, and needs privacy mode off (@BotFather → Bot Settings → Group Privacy)
to see ordinary messages.

### Commands

- `/id` — replies with the chat id (use it for `OWNER_USER_ID` / `CLEAN_GROUP_IDS`).
- `/whoami` — chat id, user id, username.
- `/list` — **owner only** (see below).

### Collected links (owner only)

Set `OWNER_USER_ID` to your user id (send `/id` to the bot in private) and press `/start` once.

- Every Telegram **group/channel** link that other users send to the bot is collected once,
  globally, with who sent it first (name, @username, id), when, and how many people sent it.
  Other links (Google, person usernames, …) are ignored.
  - `t.me/+…`, `t.me/joinchat/…`, `t.me/addlist/…` are always groups/channels/folders.
  - Public `t.me/name` links look the same as person/bot usernames, so each username is
    verified once with `getChat` in the background (one every 10 s, max 300/day) and only shown
    when Telegram confirms it's a channel or group (its title is shown too).
- `/list` shows them newest first, 10 per page, with Prev/Next/Refresh/Close buttons. Only your
  chat has `/list` in its command menu; anyone else using it gets no reply.
- When a new link arrives you get **"🔔 You got a new link"** with _Open list_ / _Dismiss_.
  Only one is ever on screen: more links while it's showing send nothing. It deletes itself
  after 60 s (or on Dismiss); the next new link after that sends a fresh one.

## Deployment (pm2)

On the server (with [Bun](https://bun.sh/) and `pm2` installed):

```bash
git clone <repo> && cd link_cleaner_bot
cp .env.example .env.local   # fill in the token etc. (pm2 runs with NODE_ENV=production,
                             # so Bun loads .env.production / .env.local — not .env.development)
bun run deploy               # install (frozen lockfile) → migrate → start/reload under pm2
pm2 save && pm2 startup      # once: keep it running across reboots
```

Update later with `git pull && bun run deploy`. Logs: `pm2 logs link-cleaner-bot`.

Run **one** instance only (the pm2 file enforces it): two processes on the same token conflict
and double every message. Back up `data/bot.db` — it holds the link bases, outbox and flood state.

## Telegram limits (anti-ban)

Every Bot API call goes through one rate limiter (`src/telegram/rate-limiter.ts`):

- one request at a time, ≥ 50 ms apart (~20/s; Telegram's ceiling is ~30/s);
- the same private chat ≥ 1.1 s apart, the same group ≥ 3.1 s apart (Telegram: ~1 msg/s per
  chat, 20 msgs/min per group);
- on **429 Too Many Requests** everything stops for `retry_after` × 1.2 + 2 s, the pause is saved
  in the database so a restart cannot skip it, and pacing slows down and recovers gradually;
- on **403** (user blocked the bot) that chat's queue is dropped instead of retried;
- deletions are batched (`deleteMessages`, up to 100 per call);
- bounded per-chat queues, so a flood of forwards can't build an endless backlog.

Large batches are therefore processed gradually: that's intentional.
