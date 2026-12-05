/**
 * The spec and the plan the model saves, and the gate that holds a build for the person: what
 * update_plan answers, the plan a question shows, the effort a step is built at, and what stops
 * a turn that writes through a hold.
 */
import type { LanguageModel, ModelMessage } from 'ai'
import { z } from 'zod'
import { isAsk } from '../shared/ask'
import type { Effort } from '../shared/params'
import type { Gate } from '../shared/settings'

/**
 * What the app is for, as the model last saved it with save_spec, for the Artefacts pane.
 * Under .apps-builder/, so every checkpoint commits it and a restore puts back the spec
 * that went with that code. Each save replaces the last: it is a statement of now, and the
 * history pane already keeps the old ones.
 */
export const SPEC = z.object({
  summary: z.string().describe('what the app is, in one or two sentences'),
  personas: z
    .array(
      z.object({
        name: z.string().describe('who, in two or three words, e.g. "Busy parent"'),
        goal: z.string().describe('what they want to get done with the app, in one sentence'),
      }),
    )
    .min(1),
  design: z.string().describe('how it looks — colours, type, mood — in a sentence or two'),
  // Three fields, not a sentence in `design`: that sentence described a desktop and a phone,
  // and the tablet got the phone's layout stretched (a feed reader, 2026-09-26). Absent from
  // a spec saved before them, which the Artefacts pane allows for.
  layouts: z
    .object({
      phone: z.string().describe('under 768px: how the main screen is arranged and how you move around it'),
      tablet: z.string().describe('768px and up: what now sits side by side that the phone stacks'),
      desktop: z.string().describe('1024px and up: how it uses the width — sidebar, columns, panels'),
    })
    .describe('the main screen on each device, each its own arrangement — never the phone one stretched'),
  screens: z
    .array(z.object({ name: z.string(), purpose: z.string().describe('what the person does there') }))
    .min(1),
  edgeCases: z.array(z.string()).describe('each case the app must handle: empty states, bad input, limits'),
})
export type Spec = z.infer<typeof SPEC>
/** A spec as read back: one saved before `layouts` existed (2026-09-26) has none, which the Artefacts pane allows for. */
export const SAVED_SPEC = SPEC.partial({ layouts: true })
export type SavedSpec = z.infer<typeof SAVED_SPEC>

/** The steps of the build, as the model last saved them with update_plan. Kept as the spec is. */
export const PLAN = z.object({
  steps: z
    .array(
      z.object({
        title: z.string().describe('the step, in a few words'),
        contract: z
          .string()
          .describe('what it does, what changes, and how you will check it, in two or three sentences'),
        status: z.enum(['pending', 'doing', 'done']),
      }),
    )
    .min(1),
})
export type Plan = z.infer<typeof PLAN>
/** The plan as a question carries it (ask_user): `next` is the step the question asks to build. */
export type AskedPlan = Plan & { next?: number }

/**
 * update_plan's result: what the model does next, by the project's gate — and whether the
 * build is now held for the person. The gate lives here and not in the system prompt, so
 * switching it never changes the cached prefix, and it arrives as the step it governs ends,
 * which is where a small model follows it.
 *
 * A new plan goes to the person under both gates: one with nothing started, or one whose
 * steps' titles or count differ from the last — a first plan sent with step 1 already doing,
 * a feature appended to a finished plan, a step renamed at the person's word. Titles, not
 * contracts: GLM rewords a contract under the same title mid-build (plants runs, 2026-09-26),
 * and that is no new plan. 'step' also stops each time a step is newly done, on
 * the next one; 'plan' does not stop again. A finish stops too when it is past
 * something the person never saw: a plan new or grown, under both gates, and under 'step'
 * more than one step done in one update. Otherwise the model is told to build
 * the one step in hand and report it done before the next: told only "carry on", GLM marked
 * step 1 doing and then wrote three steps' files over ten minutes without another word to
 * the plan (measured 2026-09-26), and the Artefacts pane said "step 1" all along.
 */
/**
 * What each question gateOf asks for is told first. The chat draws the plan above the question
 * (ask_user), so the question is one sentence: GLM wrote a three-step plan with its contracts
 * into one, and the answer, which repeats its question, filled the person's bubble with it
 * (specs/chat-improvement, 2026-10-06).
 */
const SHOWN = 'The person sees the plan above your question, every step with its contract, so do not repeat it there.'

/**
 * `build`: the hold asks whether to build — the plan, or a step of it — and not whether a finished
 * one is right, so its card carries the build's ceilings, or what is left of one (planCard).
 */
export function gateOf(gate: Gate, was: Plan | null, now: Plan): { hold: boolean; say: string; build?: true } {
  const done = (p: Plan | null) => p?.steps.filter((s) => s.status === 'done').length ?? 0
  const i = stepAt(now)
  const next = now.steps[i]
  if (!next) {
    // A finish on a plan the person has not seen — new, or grown since — holds under both
    // gates, and under 'step' so does one with more than one step done in one update: each was
    // built past a step no one said go to (seen 2026-09-30). A step renamed is neither.
    const unseen = !was || now.steps.length > was.steps.length
    if (unseen || (gate === 'step' && done(now) - done(was) > 1)) {
      return {
        hold: true,
        say:
          `Plan saved, and every step is done — but not all of it was put to the person first, so ` +
          `nothing more can be written until they answer. Check the app once more with check_app; ` +
          `if it finds a problem, say so in the question, and the fix waits for their answer. Then ` +
          `call ask_user. ${SHOWN} Say in one sentence what was built, and ask whether it is what ` +
          `they wanted, with the options "Looks right" (recommended) and "Change it".`,
      }
    }
    return { hold: false, say: 'Plan saved, and every step is done. Check the app once more, then tell the person what you built.' }
  }
  const ask = (what: string) => ({
    hold: true,
    say: `Plan saved. Stop here: call ask_user now. Nothing more can be written until they answer. ${what}`,
    build: true as const,
  })
  const changed =
    !was || was.steps.length !== now.steps.length || now.steps.some((s, k) => s.title !== was.steps[k]!.title)
  if (changed || now.steps.every((s) => s.status === 'pending')) {
    return gate === 'step'
      ? ask(
          `${SHOWN} Ask in one sentence whether to build step ${i + 1}, "${next.title}", with the ` +
            `options "Go" (recommended) and "Change it".`,
        )
      : ask(
          `${SHOWN} Ask in one sentence whether to build the plan as it stands, with the options ` +
            `"Build it" (recommended) and "Change the plan". Once they say build it, work through ` +
            `every step without stopping to ask again.`,
        )
  }
  if (gate === 'step' && done(now) > done(was)) {
    return ask(
      `A step just finished. ${SHOWN} Say in one sentence what it did, then ask whether to ` +
        `build step ${i + 1}, "${next.title}", with the options "Go" (recommended) and "Change it".`,
    )
  }
  const after = i + 1 < now.steps.length ? ` before you write any file for step ${i + 2}` : ''
  return {
    hold: false,
    say:
      `Plan saved. Build step ${i + 1}, "${next.title}", and nothing past it. Check it with ` +
      `check_app, then send update_plan with it marked done${after}.`,
  }
}

/**
 * The plan as the question that holds it shows it. Nothing runs while the question is open, so
 * a step saved as doing — GLM and Sonnet both send a first plan with step 1 doing — is shown not
 * started: drawn in progress and framed, it read as the one step being approved, under a
 * question about the whole plan (specs/chat-improvement, feedback-1). Under 'step' the question
 * is about one step, the first not done, and `next` marks it; under 'plan', and on a finished
 * plan, none is.
 */
export function askedPlan(gate: Gate, plan: Plan): AskedPlan {
  const steps = plan.steps.map((s) => (s.status === 'doing' ? { ...s, status: 'pending' as const } : s))
  const next = gate === 'step' ? stepAt(plan) : -1
  return next >= 0 ? { steps, next } : { steps }
}

/**
 * The step a plan is at: the one doing, else the first not done, else -1. gateOf names it in
 * the question and askedPlan() frames it, so the card frames the step the question is about even
 * on a plan with a step done out of order (review of #46).
 */
function stepAt(plan: Plan): number {
  const doing = plan.steps.findIndex((s) => s.status === 'doing')
  return doing >= 0 ? doing : plan.steps.findIndex((s) => s.status !== 'done')
}

/** What write_file and delete_file answer while the plan is held for the person. */
export const HELD =
  'Not written: the plan is waiting for the person. Call ask_user now, as update_plan said; ' +
  'write this after they answer.'

/** Whether a turn's last step asked the person a question: a turn that did ended for that. */
export function endsOnAsk(steps: readonly { toolCalls: readonly { toolName: string }[] }[]): boolean {
  return steps.at(-1)?.toolCalls.some((c) => isAsk(c.toolName)) ?? false
}

type Refused = { toolResults: readonly { output: unknown }[] }
const heldSteps = (steps: readonly Refused[]) => steps.filter((s) => s.toolResults.some((r) => r.output === HELD)).length

/**
 * A stop condition: the plan is held for the person and a second step wrote anyway. The first
 * can be the message that set the hold, whose writes were already on their way; by the second
 * the model has read "stop". Without it, a model that ignored HELD wrote on — refused each
 * time, at full price — to the end of its budget.
 */
export const heldAgain = ({ steps }: { steps: readonly Refused[] }) => heldSteps(steps) >= 2

/** The note for a turn heldAgain stopped, or null — none when its last step asked after all. */
export function heldStopNote(steps: readonly (Refused & { toolCalls: readonly { toolName: string }[] })[]): string | null {
  if (heldSteps(steps) < 2 || endsOnAsk(steps)) return null
  return '⚠ The plan is waiting for your go and the builder kept writing instead of asking, so the turn stopped. Say “go”, or what to change, and it carries on.'
}

/**
 * `closing`: the money is nearly spent, and the builder has been told to close (closer). From then
 * on writes are refused, as under a hold, and update_plan answers CLOSE_PLAN. `toBuild`: the hold
 * asks whether to build (gateOf's `build`), so its question is the plan's card (planCard).
 */
export type Hold = { was: Plan | null; held: boolean; closing?: boolean; toBuild?: boolean }

/**
 * What the builder is told, on the end of a tool result, once the money left is under its dearest
 * request: the turn ends on its own words and a plan that says where it stopped, not on a step cut
 * off mid-write. Run A of the character creator (2026-11-30) ended on the budget's note inside
 * step 1, with no word from the builder, and the preview read as the result.
 */
export const WRAP_UP =
  '\n\nStop building now: this message has nearly spent what it may. Send update_plan with the plan ' +
  'as it stands, a step done only if it is, then write your closing message: say what is built and ' +
  'what is left. Write no more files.'

/** What write_file, edit_file, delete_file and add_service answer once the builder was told to close. */
export const CLOSING =
  'Not written: building has stopped, because this message has nearly spent what it may. Send ' +
  'update_plan with the plan as it stands, then write your closing message: what is built and what is left.'

/** What update_plan answers once the builder was told to close. */
export const CLOSE_PLAN = 'Plan saved. Now write your closing message: what is built and what is left. Call no more tools.'

/** How many requests the close may make after the one that was told: update_plan, the closing words, a spare. */
const CLOSE_STEPS = 3

type ToolMessage = Extract<ModelMessage, { role: 'tool' }>
type Output = Extract<ToolMessage['content'][number], { type: 'tool-result' }>['output']

/** A tool result's output with the wrap-up on its end, as text whatever it was. */
function wrapped(output: Output): Output {
  if (output.type === 'text' || output.type === 'error-text') {
    return output.value.endsWith(WRAP_UP) ? output : { ...output, value: output.value + WRAP_UP }
  }
  if (output.type === 'json' || output.type === 'error-json') return { type: 'text', value: JSON.stringify(output.value) + WRAP_UP }
  if (output.type === 'content') {
    const last = output.value.at(-1)
    return last?.type === 'text' && last.text.endsWith(WRAP_UP) ? output : { ...output, value: [...output.value, { type: 'text', text: WRAP_UP.trim() }] }
  }
  return { type: 'text', value: WRAP_UP.trim() }
}

/**
 * A turn's close on money, as streamText's hooks see it. After each request (`after`, from
 * onStepEnd), the turn knows its dearest request so far; once what is left of `limit` is under it
 * and the plan has a step not done, the builder is told to close, on the end of that request's last
 * tool result (`told`, which prepareStep and chat.json apply), and `plan.closing` refuses its writes.
 *
 * `stop` is the turn's stop on money: the limit until the close was told, then CLOSE_STEPS more
 * requests, so the close runs past the limit rather than being cut by it. Keeping the dearest
 * request back is not a promise the close fits (the owner's answer to #112's question 3): a dearer
 * request than any so far, or a builder that takes all three, ends over the limit.
 */
export function closer(plan: Hold, limit: number) {
  let dearest = 0
  let told: { id: string; after: number } | undefined
  return {
    after(cost: number, spent: number, steps: number, messages: readonly ModelMessage[]) {
      dearest = Math.max(dearest, cost)
      // Not under a hold: the turn is to end on its question, and writes are refused already.
      if (told || plan.held || limit - spent >= dearest || !plan.was?.steps.some((s) => s.status !== 'done')) return
      // A request with no tool result ended the turn on its words, or on a question: there is no next.
      const id = messages.flatMap((m) => (m.role === 'tool' ? m.content : [])).findLast((p) => p.type === 'tool-result')?.toolCallId
      if (!id) return
      told = { id, after: steps }
      plan.closing = true
    },
    /** The id of the tool call whose result carries the wrap-up, for its trace line. */
    get id() {
      return told?.id
    },
    told<M extends ModelMessage>(messages: readonly M[]): M[] {
      if (!told) return [...messages]
      const id = told.id
      return messages.map((m) =>
        m.role !== 'tool'
          ? m
          : { ...m, content: m.content.map((p) => (p.type === 'tool-result' && p.toolCallId === id ? { ...p, output: wrapped(p.output) } : p)) },
      )
    },
    stop: (steps: number, spent: number) => (told ? steps - told.after >= CLOSE_STEPS : spent >= limit),
  }
}

/**
 * streamText's prepareStep: before each request, the build effort while the plan has a step not
 * yet done, else the project's own — the model thinks hard about what to build, then builds it
 * at less (see buildEffort). Read off `plan.was`, which update_plan moves, so a turn changes
 * over as soon as a plan is saved, and stays there to its end; the next turn goes back.
 *
 * Changing the effort re-reads the cached conversation once (the design log › Model settings panel),
 * and this changes it twice a plan — when building starts and at the first turn after it ends —
 * not every step: a gated build's turns are all mid-plan. Going back within the turn bought
 * nothing: its closing summary re-read the conversation uncached (Trace, 2026-09-30, ~$0.03 on
 * GLM). The next turn's first request pays it instead, unless the cache has lapsed by then
 * anyway, as it has once the person has looked at the app. Known limit: re-planning mid-build,
 * at the person's word, happens at the build effort, since the plan still has steps to do.
 */
export function effortStep(plan: Hold, build: Effort | undefined, at: (effort: Effort) => LanguageModel) {
  let building: LanguageModel | undefined
  return () => {
    if (!building && build && plan.was?.steps.some((s) => s.status !== 'done')) building = at(build)
    return building ? { model: building } : {}
  }
}
