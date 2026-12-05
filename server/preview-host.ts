/**
 * A preview's DNS label, the first of its host: `<slug>` on dev and staging, `<slug>--<suffix>` on an
 * issue's instance (AB_PREVIEW_SUFFIX, `is-131`), so that one wildcard certificate and one router serve
 * every issue's previews, `*.preview.ab-dev.example.net` (the design log, *An issue in development is served
 * at its own address*). slugify() never makes "--", so the label splits back without doubt. No imports
 * but slugify: the tests run it without a server.
 */
import { slugify } from '../shared/slug'

/** slugify() keeps 40 characters, and a DNS label holds 63. */
const MAX_SLUG = 40
const MAX_LABEL = 63
const SEPARATOR = '--'

/** The label `slug`'s preview is addressed at on the instance with this suffix ('' for none). */
export function previewLabel(slug: string, suffix: string): string {
  return suffix ? `${slug}${SEPARATOR}${suffix}` : slug
}

/**
 * The slug a host's first label addresses on the instance with this suffix, or undefined when it is not
 * one of that instance's: another instance's suffix, or none when this one has a suffix. Without a
 * suffix the label is the slug, as it always was.
 */
export function slugOfLabel(label: string, suffix: string): string | undefined {
  if (!suffix) return label
  const end = SEPARATOR + suffix
  if (!label.endsWith(end)) return undefined
  const slug = label.slice(0, -end.length)
  // `a--is-7--is-131` ends in this suffix, but `a--is-7` is no slug: slugify() never makes it.
  return slug && slug === slugify(slug) ? slug : undefined
}

/** Why the server must not start with this suffix, or undefined when it may ('' included: no suffix). */
export function suffixProblem(suffix: string): string | undefined {
  if (!suffix) return undefined
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(suffix))
    return `AB_PREVIEW_SUFFIX "${suffix}" is not a DNS label's: a-z, 0-9 and single hyphens, neither first nor last`
  const longest = MAX_SLUG + SEPARATOR.length + suffix.length
  if (longest > MAX_LABEL)
    return `AB_PREVIEW_SUFFIX "${suffix}" is too long: with a ${MAX_SLUG}-character slug the label would be ${longest} characters, and a DNS label holds ${MAX_LABEL} (a suffix of ${MAX_LABEL - MAX_SLUG - SEPARATOR.length} at most)`
  return undefined
}
