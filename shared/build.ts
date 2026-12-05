/**
 * A build's money: the ceilings an approved plan is built within, as its card offers them, and the
 * note a build ends on when money stops it before the plan's end, which the chat shows with a Go on
 * button and the preview above its frame, and the message Go on sends. Shared by the server, which
 * builds the card and writes the note, and the client, which knows the note by its first words. No
 * imports but settings.ts: the client bundle pulls this file in.
 */
import { dollars } from './settings'

/** What Go on sends: an ordinary message, which the builder reads with the plan it left. */
export const GO_ON = 'Go on with the build from the step where it stopped.'

/**
 * What an approved plan may spend, as its card offers it (the owner's answer to #112's question 1):
 * Claude Code built the character creator for about $12 at Opus xhigh, and $50 leaves room for a
 * bigger plan. The card recommends RECOMMENDED until it can estimate the build.
 */
export const CEILINGS = [5, 10, 20, 50] as const
export type Ceiling = (typeof CEILINGS)[number]
export const RECOMMENDED: Ceiling = 10
export const isCeiling = (v: unknown): v is Ceiling => CEILINGS.includes(v as Ceiling)

/** An approval as the card words it: "Build it, up to $10", or "Go, up to $10" under gate 'step'. */
export const approval = (verb: 'Build it' | 'Go', ceiling: number) => `${verb}, up to ${dollars(ceiling)}`

/** The ceiling an answer names, as approval() words it, picked or typed; null when it names none. */
export function ceilingIn(answer: string): number | null {
  const m = /\b(?:build it|go), up to \$(\d+(?:\.\d+)?)/i.exec(answer)
  return m ? Number(m[1]) : null
}

type Steps = { steps: readonly { status: 'pending' | 'doing' | 'done' }[] }

/**
 * Where a plan has got, as the note says it: "Step 1 of 5 built, 4 left", and ", step 2 in
 * progress" when one is doing. "Step N" counts the steps done, as the plan's "1 of 5 done" does.
 */
export function planPlace(plan: Steps): string {
  const n = plan.steps.length
  const done = plan.steps.filter((s) => s.status === 'done').length
  const doing = plan.steps.findIndex((s) => s.status === 'doing')
  const built = done ? `Step ${done} of ${n} built` : `No step of ${n} built yet`
  return `${built}, ${n - done} left${doing >= 0 ? `, step ${doing + 1} in progress` : ''}.`
}

/**
 * The note under a build its money stopped mid-plan: the plan's place, then what was spent of the
 * limit — the build's ceiling when the plan was approved with one (`ofBuild`), else what one message
 * may spend.
 */
export function buildStopNote(plan: Steps, spent: number, limit: number, ofBuild = false): string {
  const of = ofBuild
    ? `The build spent $${spent.toFixed(2)} of its ${dollars(limit)}.`
    : `The builder spent $${spent.toFixed(2)} of the ${dollars(limit)} one message may spend.`
  return `⚠ ${planPlace(plan)} ${of}`
}

/** Whether a note is buildStopNote's: the chat puts Go on under it, the preview shows it. */
export const isBuildStop = (text: string) => /^⚠ (Step \d+|No step) of \d+ built/.test(text)
