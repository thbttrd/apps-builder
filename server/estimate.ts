/**
 * What a plan's build will likely cost (#112, contract 3), for its card: the step count times what
 * a finished plan step has cost at this model and build effort, the median over this instance's
 * traces, all its projects. With fewer than TRACED such steps, a rough guess from the catalog's
 * prices and a step's usual tokens (STEP_TOKENS). An estimate, said as one on the card: what was
 * spent stays OpenRouter's figure (*Per-project settings*); this is the one figure apps-builder works
 * out, and nothing stops on it.
 */
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Model } from '../shared/models'
import { PROJECTS_DIR } from './project'
import { TRACE } from './trace'

/** A finished plan step as the traces have it: the model the project was set to, the effort its requests went out at, what they cost. */
export type Traced = { model: string; effort: string; usd: number }

/** The likely cost, and how many traced steps it comes from: null for the rough guess. */
export type Estimate = { usd: number; from: number | null }

/** How many traced steps the median needs before it is trusted over the rough guess. */
export const TRACED = 10

/**
 * A plan step's usual tokens, summed over its requests: the medians of 41 steps on dev's traces,
 * 2026-11-30, every model (GLM-5.3, Haiku, Opus, Gemini, GPT), about 11 requests a step. A step
 * reads the whole conversation again each request, so nearly all of it comes from the cache.
 */
export const STEP_TOKENS = { input: 306_000, cacheRead: 287_000, output: 10_000 }

type Line = { kind?: string; model?: string; effort?: string; usd?: number; tools?: { name?: string; done?: number }[] }

/**
 * The finished plan steps in one project's trace, in order: the requests after one update_plan up to
 * and including the one that marks a step more done, and the looks among them. Only steps whose
 * requests all went out at one model and one effort, and only from lines that say how far each
 * update_plan got (trace.ts, from 2026-11-30): older lines count nothing. A plan saved anew starts
 * again from its own count.
 */
export function stepsIn(lines: readonly Line[]): Traced[] {
  const out: Traced[] = []
  let last: number | undefined
  let usd = 0
  const models = new Set<string>()
  const efforts = new Set<string>()
  for (const l of lines) {
    if (l.kind === 'look' && last !== undefined) usd += l.usd ?? 0
    if (l.kind !== 'step') continue
    if (last !== undefined) {
      usd += l.usd ?? 0
      models.add(l.model ?? '')
      efforts.add(l.effort ?? '')
    }
    const done = l.tools?.find((t) => t.name === 'update_plan' && typeof t.done === 'number')?.done
    if (done === undefined) continue
    if (last !== undefined && done === last + 1 && models.size === 1 && efforts.size === 1) {
      out.push({ model: [...models][0]!, effort: [...efforts][0]!, usd })
    }
    last = done
    usd = 0
    models.clear()
    efforts.clear()
  }
  return out
}

/** Each trace read once while it does not change: its size and mtime, and what it held. */
const read = new Map<string, { size: number; at: number; steps: Traced[] }>()

/** Every finished step in every project's trace. Never throws: a trace that cannot be read counts nothing. */
export async function tracedSteps(dir = PROJECTS_DIR): Promise<Traced[]> {
  const slugs = await readdir(dir).catch(() => [] as string[])
  const each = await Promise.all(
    slugs
      .filter((s) => !s.startsWith('.'))
      .map(async (slug) => {
        const file = join(dir, slug, TRACE)
        const st = await stat(file).catch(() => null)
        if (!st) return []
        const known = read.get(file)
        if (known && known.size === st.size && known.at === st.mtimeMs) return known.steps
        const text = await Bun.file(file).text().catch(() => '')
        const lines = text.split('\n').flatMap((l) => {
          try {
            return l ? [JSON.parse(l) as Line] : []
          } catch {
            return []
          }
        })
        const steps = stepsIn(lines)
        read.set(file, { size: st.size, at: st.mtimeMs, steps })
        return steps
      }),
  )
  return each.flat()
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

/**
 * The likely cost of `steps` steps at `model` and `effort` (the effort the build will go out at,
 * '' for none): the median of the traced steps at both, from TRACED of them; else the catalog's
 * prices for STEP_TOKENS, a step's uncached input, cache reads and output each at its own price,
 * the cache at the input's where the catalog states none. Null with neither: no catalog entry, or a
 * router's, priced by where it routes.
 */
export function estimate(steps: number, model: string, effort: string, traced: readonly Traced[], entry: Model | undefined): Estimate | null {
  const here = traced.filter((t) => t.model === model && t.effort === effort).map((t) => t.usd)
  if (here.length >= TRACED) return { usd: steps * median(here), from: here.length }
  if (!entry || entry.prompt < 0 || entry.completion < 0) return null
  const { input, cacheRead, output } = STEP_TOKENS
  const step = (entry.prompt * (input - cacheRead) + (entry.cacheRead ?? entry.prompt) * cacheRead + entry.completion * output) / 1e6
  return { usd: steps * step, from: null }
}
