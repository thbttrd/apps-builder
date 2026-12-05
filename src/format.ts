import type { Credit } from './api'

/**
 * "3h ago". Both the project cards and the snapshot timeline are ordered by recency, so
 * the unit carries the meaning and a minute of precision would be noise.
 */
export function ago(iso?: string): string {
  const secs = (Date.now() - Date.parse(iso ?? '')) / 1000
  if (!Number.isFinite(secs) || secs < 90) return 'just now'
  const [n, unit] =
    secs < 3600 ? [secs / 60, 'm'] : secs < 86_400 ? [secs / 3600, 'h'] : [secs / 86_400, 'd']
  return `${Math.round(n)}${unit} ago`
}

/** Dollars as the spend counter says them: two decimals, four under a cent. */
export const money = (usd: number) => (usd >= 0.01 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`)

/** The credit left on OpenRouter, when it is known (GET /api/credit). */
export type KnownCredit = Exclude<Credit, { left: null }>
export const known = (c: Credit | null): c is KnownCredit => c !== null && c.left !== null

const PERIOD = { daily: ' today', weekly: ' this week', monthly: ' this month' } as const

/**
 * What pointing at the figure says: whose figure it is, and when OpenRouter was read. It trails
 * the spend counter by a minute or two (OpenRouter books a turn late), which the time makes plain.
 */
export function creditTitle(c: KnownCredit): string {
  const asOf = `as of ${new Date(c.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`
  if (c.of === 'account') return `OpenRouter credit left, ${asOf}`
  // In UTC: OpenRouter resets a limit at midnight UTC, which west of Greenwich is the evening before.
  const resets = c.resets ? `, resets on ${new Date(c.resets).toLocaleDateString([], { day: 'numeric', month: 'long', timeZone: 'UTC' })}` : ''
  return `OpenRouter credit left on this key${c.every ? PERIOD[c.every] : ''}${resets}, ${asOf}`
}
