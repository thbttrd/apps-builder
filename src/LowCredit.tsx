import { dollars } from '../shared/settings'
import type { Credit } from './api'
import { known, money } from './format'

/** Where the credit is bought: payment happens on openrouter.ai, never here. */
const ADD_CREDIT = 'https://openrouter.ai/settings/credits'

/**
 * The line above the composer, and above the start page's box, while the credit left on OpenRouter
 * is less than one message may spend (Spend per message, More › Harness): the builder may stop
 * mid-turn when it runs out. It warns and nothing more: Send and Enter work as they do without it
 * (the owner's choice, 2026-11-29, #109). Measured against the spend per message only, not the
 * credit OpenRouter holds per request, which depends on the provider it routes to and is known only
 * once the request is out. Nothing while the credit is unknown. Amber, as the note for a missing key.
 */
export default function LowCredit({ credit, budget, className = '' }: { credit: Credit | null; budget: number; className?: string }) {
  if (!known(credit) || credit.left >= budget) return null
  return (
    <p className={`rounded-xl bg-amber-500/10 text-amber-700 dark:text-amber-400 px-3 py-2.5 text-sm ${className}`}>
      {money(credit.left)} left on OpenRouter, less than the {dollars(budget)} one message may spend here. The builder may stop
      mid-turn when it runs out.{' '}
      <a href={ADD_CREDIT} target="_blank" rel="noreferrer" className="font-medium underline underline-offset-2 hover:no-underline">
        Add credit
      </a>
    </p>
  )
}
