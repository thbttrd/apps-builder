/**
 * How a slug and an instance's suffix make a preview host's first label, and back (server/preview-host.ts).
 * No server: dispatch.ts reads every host through slugOfLabel, previews.ts writes every address through
 * previewLabel, and api.ts refuses to boot on what suffixProblem refuses.
 */
import { expect, test } from 'bun:test'
import { previewLabel, slugOfLabel, suffixProblem } from '../server/preview-host'
import { slugify } from '../shared/slug'

const LONGEST = slugify('x'.repeat(80))

test('a slug and a suffix make one label, `<slug>--<suffix>`, and the label gives the slug back, for a 40-character slug too', () => {
  expect(previewLabel('demo-app', 'is-131')).toBe('demo-app--is-131')
  expect(slugOfLabel('demo-app--is-131', 'is-131')).toBe('demo-app')
  expect(LONGEST).toHaveLength(40)
  const label = previewLabel(LONGEST, 'is-131')
  expect(label.length).toBeLessThanOrEqual(63)
  expect(slugOfLabel(label, 'is-131')).toBe(LONGEST)
  // The longest suffix allowed still fits, with the longest slug.
  const widest = previewLabel(LONGEST, 'i'.repeat(21))
  expect(widest).toHaveLength(63)
  expect(slugOfLabel(widest, 'i'.repeat(21))).toBe(LONGEST)
})

test('without a suffix the label is the slug, as today', () => {
  expect(previewLabel('demo-app', '')).toBe('demo-app')
  expect(slugOfLabel('demo-app', '')).toBe('demo-app')
  // dev reads whatever it is sent as a slug, as it always has: a name it has no preview for is its 503.
  expect(slugOfLabel('demo-app--is-131', '')).toBe('demo-app--is-131')
})

test('a label carrying another instance’s suffix, or none when one is set, is nobody’s', () => {
  expect(slugOfLabel('demo-app--is-7', 'is-131')).toBeUndefined()
  expect(slugOfLabel('demo-app--is-1310', 'is-131')).toBeUndefined()
  expect(slugOfLabel('demo-app', 'is-131')).toBeUndefined()
  // Ends in the suffix, but what is left is no slug: empty, or one slugify() never makes.
  expect(slugOfLabel('--is-131', 'is-131')).toBeUndefined()
  expect(slugOfLabel('is-131', 'is-131')).toBeUndefined()
  expect(slugOfLabel('demo--is-7--is-131', 'is-131')).toBeUndefined()
  expect(slugOfLabel('Demo--is-131', 'is-131')).toBeUndefined()
})

test('a suffix that is not a DNS label’s characters, or too long for a 40-character slug, is refused', () => {
  for (const ok of ['', 'is-131', 'is-0', 'a', 'i'.repeat(21)]) expect(suffixProblem(ok)).toBeUndefined()
  for (const bad of ['IS-131', 'is_131', 'is--131', '-is-131', 'is-131-', 'is.131', 'is 131', 'é']) {
    expect(suffixProblem(bad)).toContain('a-z, 0-9 and single hyphens')
  }
  expect(suffixProblem('i'.repeat(22))).toContain('a DNS label holds 63')
})
