/**
 * How long a deleted project waits in the trash: the server removes it for good after that
 * (server/trash.ts), and the trash screen counts the days left from it. One number, so the two
 * cannot disagree.
 */
export const TRASH_DAYS = 30
export const DAY_MS = 86_400_000

/** Whole days left before a project deleted at `deletedAt` is removed for good, at `now`; never below 0. */
export const daysLeft = (deletedAt: string, now = Date.now()) =>
  Math.max(0, Math.ceil((Date.parse(deletedAt) + TRASH_DAYS * DAY_MS - now) / DAY_MS))
