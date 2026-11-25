import { env } from '../service/validate-env'

/** The owner is identified by OWNER_USER_ID (their user id = their private chat id with the bot). */
export const ownerEnabled = () => env.OWNER_USER_ID !== 0

export const isOwner = (userId: number | undefined) =>
  ownerEnabled() && userId === env.OWNER_USER_ID
