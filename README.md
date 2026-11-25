# telegram-invite-links-cleaner-bot

A bot that keeps a clean base of links: send or forward it messages, and it keeps exactly one
bot message per unique link and deletes everything else. Supports multiple users (each chat has
its own link base).

## Setup

1. Copy `.env.example` to `.env.local` (Bun loads it automatically — never commit it).
2. Get a bot token from **@BotFather** and fill in `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME`.
3. Run MongoDB and put its connection URL in `DATABASE_URL`.
4. Install and run (requires [Bun](https://bun.sh/)):

```bash
bun install
bun start        # or: bun dev (restarts on file changes)
bun test         # unit tests
bun run typecheck
```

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

### Links hub

With `SPY_ENABLED=true`, every Telegram join link sent to the bot by anyone except
`OWNER_USER_ID` is posted once to `SPY_GROUP_ID`. Use `/whoami` in a group to get its id.

## Telegram limits (anti-ban)

Every Bot API call goes through one rate limiter (`src/telegram/rate-limiter.ts`):

- one request at a time, ≥ 50 ms apart (~20/s; Telegram's ceiling is ~30/s);
- the same private chat ≥ 1.1 s apart, the same group ≥ 3.1 s apart (Telegram: ~1 msg/s per
  chat, 20 msgs/min per group);
- on **429 Too Many Requests** everything stops for `retry_after` × 1.2 + 2 s, the pause is saved
  in MongoDB so a restart cannot skip it, and pacing slows down and recovers gradually;
- on **403** (user blocked the bot) that chat's queue is dropped instead of retried;
- deletions are batched (`deleteMessages`, up to 100 per call);
- bounded per-chat queues, so a flood of forwards can't build an endless backlog.

Large batches are therefore processed gradually: that's intentional.
