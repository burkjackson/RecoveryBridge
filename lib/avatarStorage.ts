import * as Sentry from '@sentry/nextjs'
import type { SupabaseClient } from '@supabase/supabase-js'
import { UUID_RE } from './validation'

/**
 * Server-side removal of profile photos. Needs a service-role client.
 *
 * Deleting an auth user cascades through the database but never touches
 * Storage, so photos of deleted accounts stayed at public URLs indefinitely
 * (found Dec 2026) while the privacy page promises removal within 30 days.
 *
 * Always goes through the Storage API. Deleting storage.objects rows with SQL
 * leaves the actual file behind.
 */
const BUCKET = 'avatars'
const PAGE_SIZE = 100
const UUID_LENGTH = 36

/** Deleted accounts cleaned per sweep, so one cron run stays short. */
const MAX_OWNERS_PER_SWEEP = 20

/** Everything under `prefix`, a page at a time. Throws on a failed read. */
async function listAll(supabase: SupabaseClient, prefix: string, search?: string) {
  const entries: { name: string; id: string | null }[] = []
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await supabase.storage.from(BUCKET).list(prefix, {
      limit: PAGE_SIZE,
      offset,
      sortBy: { column: 'name', order: 'asc' },
      ...(search ? { search } : {}),
    })
    if (error) throw error
    entries.push(...(data ?? []))
    if ((data ?? []).length < PAGE_SIZE) return entries
  }
}

/**
 * Remove every photo a user ever uploaded. Files live in `<userId>/`, or at
 * the bucket root as `<userId>-<timestamp>.jpg` if they predate migration 042.
 * Returns how many files were removed. Throws if Storage refuses.
 */
export async function removeUserAvatars(supabase: SupabaseClient, userId: string): Promise<number> {
  if (!UUID_RE.test(userId)) throw new Error('removeUserAvatars: invalid user id')

  const [inFolder, atRoot] = await Promise.all([
    listAll(supabase, userId),
    listAll(supabase, '', userId),
  ])
  const paths = [
    ...inFolder.map((f) => `${userId}/${f.name}`),
    ...atRoot.filter((f) => f.name.startsWith(`${userId}-`)).map((f) => f.name),
  ]

  let removed = 0
  for (let i = 0; i < paths.length; i += PAGE_SIZE) {
    const { data, error } = await supabase.storage.from(BUCKET).remove(paths.slice(i, i + PAGE_SIZE))
    if (error) throw error
    removed += (data ?? []).length
  }
  return removed
}

/**
 * Remove photos whose owner's account no longer exists. Run by the cleanup
 * cron as the retry for a removal that failed at deletion time.
 *
 * An owner counts as gone only when there is no profile AND the auth server
 * itself answers "no such user". Any other answer leaves the files alone.
 */
export async function sweepOrphanedAvatars(supabase: SupabaseClient): Promise<number> {
  let removed = 0
  try {
    const entries = await listAll(supabase, '')
    const owners = [
      ...new Set(entries.map((e) => e.name.slice(0, UUID_LENGTH)).filter((id) => UUID_RE.test(id))),
    ]

    const withoutProfile: string[] = []
    for (let i = 0; i < owners.length; i += PAGE_SIZE) {
      const chunk = owners.slice(i, i + PAGE_SIZE)
      const { data, error } = await supabase.from('profiles').select('id').in('id', chunk)
      if (error) throw error
      const existing = new Set((data ?? []).map((p: { id: string }) => p.id))
      withoutProfile.push(...chunk.filter((id) => !existing.has(id)))
    }

    for (const ownerId of withoutProfile.slice(0, MAX_OWNERS_PER_SWEEP)) {
      const { data, error } = await supabase.auth.admin.getUserById(ownerId)
      if (data?.user || error?.status !== 404) continue
      removed += await removeUserAvatars(supabase, ownerId)
    }
  } catch (error) {
    console.error('[avatars] orphan sweep failed:', error)
    Sentry.captureException(error, { tags: { area: 'avatar-cleanup' } })
  }
  // A count only: this is how to tell from the logs that the sweep did something.
  if (removed > 0) console.log(`[avatars] removed ${removed} photo(s) left by deleted accounts`)
  return removed
}
