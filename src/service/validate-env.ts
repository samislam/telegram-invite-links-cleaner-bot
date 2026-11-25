// Bun loads .env, .env.development (when NODE_ENV is unset/development) and .env.local
// automatically — no dotenv needed.
import { cleanEnv, str, bool, num } from 'envalid'

export const env = cleanEnv(process.env, {
  TELEGRAM_BOT_TOKEN: str(),
  TELEGRAM_BOT_USERNAME: str(),
  DATABASE_URL: str(),
  ONLY_JOIN_LINKS: bool({ default: false }),
  /** Your user id (send /id to the bot). Enables /list + new-link notifications. 0 = off. */
  OWNER_USER_ID: num({ default: 0 }),
  /** Timezone for dates in /list, e.g. Asia/Damascus. */
  OWNER_TIMEZONE: str({ default: 'UTC' }),
  /** The "You got a new link" notification deletes itself after this many seconds. */
  NOTIFY_TTL_SECONDS: num({ default: 60 }),
  /** Public t.me/name links are verified with one getChat each — slowly and with a daily cap. */
  USERNAME_CHECK_INTERVAL_MS: num({ default: 10_000 }),
  USERNAME_CHECKS_PER_DAY: num({ default: 300 }),
  /** Comma-separated group ids the bot may clean. Private chats are always cleaned. */
  CLEAN_GROUP_IDS: str({ default: '' }),
  /** Messages arriving less than this apart are processed as one batch. */
  BATCH_IDLE_MS: num({ default: 2500 }),
  /** A batch closes at most this long after its first message. */
  BATCH_MAX_WAIT_MS: num({ default: 30_000 }),

  // --- Telegram rate limits (defaults are deliberately conservative — don't lower them) ---
  /** Min gap between ANY two API calls. 50 ms ≈ 20/s (Telegram's ceiling is ~30/s). */
  TG_GLOBAL_INTERVAL_MS: num({ default: 50 }),
  /** Min gap between calls to the same private chat (Telegram: ~1 msg/s per chat). */
  TG_PRIVATE_CHAT_INTERVAL_MS: num({ default: 1100 }),
  /** Min gap between calls to the same group/channel (Telegram: 20 msgs/min per group). */
  TG_GROUP_CHAT_INTERVAL_MS: num({ default: 3100 }),
  TG_MAX_RETRIES: num({ default: 5 }),
  TG_MAX_QUEUE_PER_CHAT: num({ default: 500 }),
})

export const cleanGroupIds = new Set(
  env.CLEAN_GROUP_IDS.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter(Number.isFinite)
)
