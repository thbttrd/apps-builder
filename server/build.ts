/**
 * A build's ceiling (#112, contract 2): what the person chose on the plan's card, what the build has
 * spent against it, and the plan's step titles it was chosen for, in build.json beside plan.json. A
 * build's messages — its cards' answers and Go on — stop on what is left of it, not on Spend per
 * message, so a plan approved once is built to its end, across messages, within what was chosen.
 *
 * Under .apps-builder/, so every checkpoint commits it and a restore puts it back with the plan it
 * went with (the owner's answer to question 5): a restore to before the approval leaves none, one to
 * mid-build what had been spent by then. project.json's tally is held through a restore; this is not.
 */
import { join } from 'node:path'
import { z } from 'zod'
import { type Question, pending } from '../shared/ask'
import { CEILINGS, GO_ON, RECOMMENDED, approval, ceilingIn, isCeiling } from '../shared/build'
import { short } from '../shared/models'
import { type Gate, dollars } from '../shared/settings'
import type { Estimate } from './estimate'
import type { Plan } from './plan'
import { META_DIR, readJson, writeJson } from './project'

export const BUILD_FILE = join(META_DIR, 'build.json')

const BUILD = z.object({ ceiling: z.number().positive(), spent: z.number().min(0), titles: z.array(z.string()) })
export type Build = z.infer<typeof BUILD>

/**
 * The build that holds for `plan`, or null: one chosen for these step titles. A plan whose steps
 * changed went back to its card (gateOf), and the ceiling chosen for the old steps no longer holds.
 * Titles, as gateOf counts a new plan, not contracts, which GLM rewords mid-build.
 */
export function holding(build: Build | null, plan: Plan | null): Build | null {
  if (!build || !plan || build.titles.length !== plan.steps.length) return null
  return plan.steps.every((s, i) => s.title === build.titles[i]) ? build : null
}

/** build.json, or null when there is none or it is of another shape. Never throws. */
export const readBuild = (dir: string): Promise<Build | null> =>
  readJson<unknown>(join(dir, BUILD_FILE), null).then((v) => BUILD.safeParse(v).data ?? null, () => null)

export const writeBuild = (dir: string, build: Build) => writeJson(join(dir, BUILD_FILE), build)

/** Whether the question `past` ends on is a plan's card: code put the plan in its call (tools.ts). */
export function answersPlan(past: readonly { role: string; content: unknown }[]): boolean {
  const open = pending(past)
  if (!open) return false
  const asked = past[open.at - 1]?.content
  return Array.isArray(asked) && asked.some((p: { toolCallId?: string; input?: { plan?: unknown } }) => open.ids.includes(p.toolCallId ?? '') && !!p.input?.plan)
}

/** A Go on a step's card, picked ("→ Go") or typed ("go"). */
const go = (message: string) => /(^|→ )go\b(?!,)/im.test(message)

/**
 * What `message` does to the build: whether it is one of the build's messages, and the build it
 * runs under. On the plan's card (`card`), a ceiling named is a new build, counted from nothing,
 * and one not offered is refused; a Go carries on the build that holds. Go on gives the build that
 * holds a new ceiling of the same size, counted from there (the owner's answer to question 4). An
 * approval that names no ceiling — typed, or picked on a card from before the ceilings — builds as
 * any other message does, under Spend per message: nothing spends more than the person chose.
 */
export function buildOf(
  message: string,
  card: boolean,
  stored: Build | null,
  plan: Plan | null,
): { building: boolean; build: Build | null } | { refused: string } {
  const held = holding(stored, plan)
  if (!plan?.steps.some((s) => s.status !== 'done')) return { building: false, build: held }
  const titles = plan.steps.map((s) => s.title)
  if (card) {
    const ceiling = ceilingIn(message)
    if (ceiling !== null) {
      if (!isCeiling(ceiling)) return { refused: `a build's ceiling is one of ${CEILINGS.map(dollars).join(', ')}, not ${dollars(ceiling)}` }
      return { building: true, build: { ceiling, spent: 0, titles } }
    }
    return { building: !!held && go(message), build: held }
  }
  if (message === GO_ON && held) return { building: true, build: { ...held, spent: 0 } }
  return { building: false, build: held }
}

/** A build's likely cost as its card says it (estimate.ts): the figure, and what it was worked out for. */
export type Likely = Estimate & { steps: number; model: string; effort: string }

/** A likely cost as the card says it: "$6", or "$0.40" under a dollar. */
const about = (usd: number) => (usd < 1 ? `$${usd.toFixed(2)}` : `$${Math.round(usd)}`)

/**
 * The plan's card as code words it, the way designCard builds ask_design's: in the question the
 * model wrote about building — the one offering Build it or Go, else its first — the options are
 * replaced. With no build holding for the plan, one approval per ceiling. With a likely cost, the
 * smallest ceiling above it is recommended and listed first, and says the cost, where it comes from,
 * and past the largest ceiling that the build will likely stop before its end; without one, RECOMMENDED
 * is, in its place. With a build holding, Go and what is left of it.
 */
export function planCard(questions: readonly Question[], gate: Gate, build: Build | null, likely: Likely | null = null): Question[] {
  const at = Math.max(0, questions.findIndex((q) => q.options.some((o) => /^(build it|go)\b/i.test(o.label))))
  const verb = gate === 'step' ? 'Go' : 'Build it'
  const change = { label: gate === 'step' ? 'Change it' : 'Change the plan' }
  const recommended = likely ? (CEILINGS.find((c) => c > likely.usd) ?? CEILINGS.at(-1)!) : RECOMMENDED
  const said =
    likely &&
    `Likely cost: about ${about(likely.usd)} (${likely.steps} steps, ${short(likely.model)} building${likely.effort ? ` at ${likely.effort}` : ''}; ` +
      `${likely.from === null ? 'a rough guess: few builds here at this model' : `from ${likely.from} steps built here`}).` +
      `${likely.usd > recommended ? ' The build will likely stop before its end.' : ''}`
  const order = likely ? [recommended, ...CEILINGS.filter((c) => c !== recommended)] : CEILINGS
  const options = build
    ? [{ label: 'Go (recommended)', description: `$${Math.max(0, build.ceiling - build.spent).toFixed(2)} of the build's ${dollars(build.ceiling)} left` }, change]
    : [
        ...order.map((c) => ({
          label: `${approval(verb, c)}${c === recommended ? ' (recommended)' : ''}`,
          ...(c === recommended && said && { description: said }),
        })),
        change,
      ]
  return questions.map((q, i) => (i === at ? { ...q, options, multiSelect: false } : q))
}
