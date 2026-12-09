# telegram-invite-links-cleaner-bot

A Telegram bot that keeps a **clean list of links**: forward it messages full of links and it
keeps exactly one copy of each new link and deletes everything else. Every user gets their own
clean list. The owner additionally gets a private, paginated list of all group/channel links
that other people send to the bot.

Built to **never get the bot banned**: every Telegram call goes through one rate limiter that
paces messages well below Telegram's limits and fully respects flood waits (see
[Anti-ban](#anti-ban-how-the-bot-respects-telegram)).

---

## Quick start

Requires [Bun](https://bun.sh/).

1. Create a bot with **@BotFather** → copy the token.
2. `cp .env.example .env.local` and fill in `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME`.
3. Install and run:

   ```bash
   bun install    # also generates the database client
   bun start      # creates/updates the SQLite database, then starts the bot
   ```

4. Open your bot in Telegram, press **Start**, send **`/id`** → it replies with a number.
5. Put that number in `.env.local` as `OWNER_USER_ID=…` and restart (`Ctrl+C`, `bun start`).
   You are now the owner: `/list` and new-link notifications are enabled.

---

## Using it

### Cleaning links

Forward the bot a bunch of messages — one with many links, many with one link, or a mix:

```
msg 1: "Join us! https://t.me/+AbC123xyz  and t.me/coolchannel"
msg 2: "🔥 https://t.me/+AbC123xyz 🔥"         ← same invite again
msg 3: (photo) caption: "t.me/+NewOne456"
msg 4: "hello everyone"                         ← no link
msg 5: "https://t.me/+OldLink789"               ← you sent it last week
```

Messages arriving less than ~2.5 s apart are treated as **one batch**. For that batch:

1. Your messages are deleted and `⏳ Processing...` appears.
2. It changes to:
   ```
   Found 5 links
   2 duplicates
   3 new

   Sending now the cleaned links...
   ```
3. The new links arrive one by one (about one per second):
   ```
   https://t.me/+AbC123xyz
   https://t.me/coolchannel
   https://t.me/+NewOne456
   ```
4. The status message disappears and a result appears; **OK** deletes it:
   ```
   ✅ Successfully processed 5 links
   2 duplicates
   3 new                         [ OK ]
   ```

What counts as a duplicate: `http://`/`https://`, `www.`, trailing slashes and punctuation are
ignored; `telegram.me` = `t.me`; `t.me/joinchat/X` = `t.me/+X`; usernames are
case-insensitive. Links in **photo/video captions** and links **hidden behind words** are found
too. A batch with no links at all is just deleted (no status/result messages).

`ONLY_JOIN_LINKS=true` keeps only Telegram join links (`t.me/+…`, `t.me/joinchat/…`,
`t.me/addlist/…`, `t.me/<name>`; a post link `t.me/chan/123` becomes `t.me/chan`).

### Links other people send (owner only)

Anyone can use the bot for their own clean list. Separately, every **group or channel link**
another user sends is saved once for the owner — who sent it first (name, @username, id), when,
and how many people sent it. Other links (Google, person usernames, …) are ignored.

- `t.me/+…`, `t.me/joinchat/…`, `t.me/addlist/…` are always groups/channels/folders.
- A bot link with parameters (`t.me/SomeBot?start=abc`) is its own link — `?start=abc` and `?start=xyz` are two.
- Public `t.me/name` links are listed as they are — they aren't looked up (a username lookup is
  Telegram's most limited call), so one may be a person or a bot rather than a group.

When a new one arrives, the owner gets:

```
🔔 You got a new link
   [📥 Open list]  [✖️ Dismiss]
```

Only one is ever on screen — ten people sending links in that minute still means one
notification. It deletes itself after 60 s (or on Dismiss).

### `/list` (owner only)

```
📥 Collected links · page 1/3 · 27 total

1. https://t.me/+NewOne456
📢 private invite
👤 Ahmad Ali · @ahmad · id 5512345678
🕒 26 Nov 2026, 14:32 · sent by 3 people
...
 [◀️ Prev] [1/3] [Next ▶️]
 [🔄 Refresh]  [✖️ Close]
```

Newest first, 10 per page; the buttons edit the same message. Only the owner sees `/list` in
the command menu — anyone else typing it gets no reply.

Paging: ⏮ first · ◀️ · **n/N 🔢** · ▶️ · last ⏭. Tap the page counter and send a page number to jump
straight there (the prompt and your number are cleaned up).

**⏩ Next to process: page N** jumps to the first page (from the newest) that still has a link not in
your chat — carry on where you stopped.

**📤 Process this page** works as if you copied the page and pasted it to the bot: its links go
through the cleaner in your chat — only the new ones are sent, duplicates are skipped, and you get
the usual result. Once every link on a page is in your chat, the page shows **✅ processed** and
the button goes away (a page only gets ✅ again if new links land on it).

### Known expired links (owner reports them)

A bot can't tell an invite is dead until someone says so, so the owner reports them:

```
/report_expired
any text, links anywhere — repeats and junk are fine
https://t.me/+AbC123xyz
https://t.me/+Dead456xyz
```

(`/report-expired` typed by hand works too — Telegram commands can't contain "-", so the menu
shows the underscore form.) The links are keyed exactly like the cleaner keys them.

- Every message where the bot previously sent one of those links to someone gets a 👻 reaction
  (Telegram only allows its fixed reaction list for bots — ❌ isn't on it). This runs in the
  background, one call at a time through the rate limiter.
- Each affected user gets **one** notification, however many links were reported:
  "Found 13 known expired/banned links, they have been marked with 👻 for you…" `[ OK ]`.
  It has **OK** and **🗑 Delete them** (deletes every message carrying a known expired link from that chat).
  Until the user answers, a later report deletes it and sends a new one with the running total (never a pile);
  OK / Delete them reset the count to zero.
- From then on, when someone sends a known expired link that's new in their chat, it's still
  sent, marked 👻, and the result counts it: `4 known expired`.

`/unreport_expired <links>` takes them off the list and removes the 👻 (no notifications).

On the server: put the links (one per line, or any text) in `data/report-expired.txt` and restart
the bot — it runs the same flow at startup, sends you the summary and renames the file so it runs once.

Thousands of links? Send a `.txt` file instead: with `/report_expired` (or `/unreport_expired`)
as its caption, or just the TGEngine app's export — Link checks → **Export dead links** shares
`tgengine-expired-links.txt`, and the bot reports a file with that name without a caption.

### `/separator`

Alone: the bot posts a separator line (`━━━━━━━━━━━━━━━━━━`) and the command disappears. With text after it
(line breaks fine): your message stays exactly as sent — not cleaned, not processed, links in it untouched.

### Commands

| Command             | Who      | What                                                       |
| ------------------- | -------- | ---------------------------------------------------------- |
| `/start`            | everyone | short intro                                                |
| `/help`             | everyone | how to use it                                              |
| `/id`               | everyone | replies with the chat id only (use it for `OWNER_USER_ID`) |
| `/list`             | owner    | collected group/channel links                              |
| `/report_expired`   | owner    | report the links in the message as expired / banned        |
| `/unreport_expired` | owner    | take links off the expired list                            |

Repeating the same command within 5 s gets no second reply.

### Groups

The bot works in **private chats only**. If someone adds it to a group it posts a 3-line note
(what it is + a link to its private chat) and leaves. Re-adding it within an hour makes it leave
silently. In channels it leaves without posting.

---

## Configuration

All settings live in `.env.local` — see [`.env.example`](.env.example) for every option with
its default. The ones you normally set: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`,
`OWNER_USER_ID`, `OWNER_TIMEZONE`, `ONLY_JOIN_LINKS`. Restart after changing anything.

The database is a single SQLite file (`data/bot.db` by default): per-user link lists, the
outbox of links still to send, collected links, and the rate limiter's saved state.
**Back it up** — deleting it means every link is "new" again.

---

## Deployment (pm2)

On the server (Bun + `pm2` installed):

```bash
git clone <repo> && cd link_cleaner_bot
cp .env.example .env.local   # fill it in. pm2 runs with NODE_ENV=production, so Bun loads
                             # .env.production / .env.local (NOT .env.development)
bun run deploy               # install (frozen lockfile) → migrate DB → start/reload in pm2
pm2 save && pm2 startup      # once: keep it running across reboots
```

Update later: `git pull && bun run deploy`. Logs: `pm2 logs link-cleaner-bot`.

Run **one** copy per bot token. The pm2 file enforces a single process, and the bot also takes
a lock in the database: a second copy (e.g. `bun dev` on your laptop with the production token
and the same database) refuses to start. Never run two copies against the same token even with
different databases — Telegram allows only one poller per token.

---

## Anti-ban: how the bot respects Telegram

Every Telegram call — sends, edits, deletes, button answers, lookups — goes through **one rate
limiter** (`src/telegram/rate-limiter.ts`). There is no other path to Telegram.

- **One request at a time**, at least 50 ms apart (~20/s; Telegram allows ~30/s).
- **Per chat**: ≥ 1.1 s between calls to the same private chat (Telegram: ~1/s), ≥ 4 s for
  groups/usernames (Telegram: 20/min). Big batches are therefore deliberately slow — 100 new
  links take about 2 minutes.
- **Flood waits (429)**: everything stops for `retry_after × 1.2 + 2 s`; the pause is saved in
  the database so a restart can't skip it. Afterwards the bot runs at half speed (or slower
  after repeated 429s), recovering gradually over ~15-minute steps — also saved.
- **Username lookups** are never retried after a 429; lookups then pause for at least an hour.
  They also always keep their 10 s gap and their 300/day budget, whatever users send.
- **Users who block the bot** (403 / Telegram's "blocked" update): the bot stops calling them
  immediately — no more attempts, even after restarts — until they write to it again. Their
  undelivered links wait in the outbox and are sent then.
- **Loops are sequential**: each message in a batch is sent only after the previous one
  finished; the outbox is resent one chat at a time after a restart — never a burst.
- **Bounded queues** (per chat and in total); button answers that would arrive too late are
  dropped instead of sent.
- **One instance only** (pm2 + database lock); a bad token or a second poller makes the bot wait
  60 s before exiting, so pm2 can't restart it in a fast loop. Restarts back off exponentially.

---

## Development

```bash
bun dev               # migrate + run with auto-restart
bun test              # unit tests + SQLite integration tests (throwaway database)
bun run typecheck
bun run lint          # ESLint (type-aware; flags un-awaited promises)
bun run format        # Prettier
bun run check         # all of the above
bun run db:migrate    # after editing prisma/schema.prisma: create + apply a migration
```

Layout: `src/telegram/` rate limiter and batched deletes · `src/listeners/` commands and the
cleaner · `src/cleaner/` batching and texts · `src/collector/` collected links · `src/owner/` `/list` and notifications · `src/links/` link parsing ·
`src/db/` Prisma client and state · `prisma/` schema and migrations.
