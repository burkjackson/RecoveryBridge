import * as Sentry from '@sentry/nextjs'
import type { SupabaseClient } from '@supabase/supabase-js'
import { removeUserAvatars } from './avatarStorage'
import { endSessionRoleStates } from './serverSessionState'

/**
 * Deletes a user's account: ends any session they're currently active in (so
 * the other participant isn't left in a chat with a ghost), restores that
 * other participant's role_state the same way a normal session end does,
 * then deletes the auth user — which cascades to public.profiles and
 * everything hanging off it via FK (messages, favorites, push subscriptions,
 * …). Storage isn't part of that cascade, so their photos are removed
 * separately afterwards.
 *
 * Shared by the self-service delete route and the admin delete route so an
 * account disappears the same way no matter who triggered it — before this
 * was extracted, the admin path skipped the session cleanup entirely and
 * left the counterpart mid-chat with someone who no longer existed, stuck
 * `offline` until the cleanup cron's timeout caught it. Caller supplies its
 * own service-role client and is responsible for auth/authorization before
 * calling this — it does no permission checking of its own. Throws on a
 * failed `auth.admin.deleteUser` call; the caller decides how to report it.
 */
export async function deleteUserAccount(
  supabaseAdmin: SupabaseClient,
  userId: string
): Promise<void> {
  const { data: endedSessions } = await supabaseAdmin
    .from('sessions')
    .update({ status: 'ended', ended_at: new Date().toISOString() })
    .eq('status', 'active')
    .or(`listener_id.eq.${userId},seeker_id.eq.${userId}`)
    .select('id, listener_id, seeker_id, accepted_at')

  // Whichever side `userId` was on is about to be deleted anyway, so only
  // the other person's state actually matters here — but running the normal
  // two-sided update is simpler than special-casing which side to skip.
  await Promise.all(
    (endedSessions ?? []).map(async (session) => {
      try {
        // A direct connect the listener never accepted wasn't a
        // conversation: the listener never left the pool, and a seeker whose
        // chosen listener just deleted their account goes back to
        // 'requesting', not 'offline'. Keyed off the session's own
        // accepted_at (sessions-connect rule, #34).
        const wasAccepted = Boolean(session.accepted_at)
        await endSessionRoleStates(
          supabaseAdmin,
          { seekerId: session.seeker_id, listenerId: session.listener_id },
          {
            wasAccepted,
            restoreListener: wasAccepted,
            // The account being deleted must not be put back in the queue.
            restoreSeeker: wasAccepted || session.seeker_id !== userId,
          }
        )
      } catch (err) {
        console.error(`Could not sync role_state for session ${session.id} during account deletion:`, err)
      }
    })
  )

  const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(userId)
  if (deleteError) throw deleteError

  // The account is gone at this point, so a Storage failure must not be
  // reported to the person as "we could not delete your account". The cleanup
  // cron's orphan sweep retries it.
  try {
    await removeUserAvatars(supabaseAdmin, userId)
  } catch (err) {
    console.error('Could not remove photos for a deleted account:', err)
    Sentry.captureException(err, { tags: { area: 'avatar-cleanup' } })
  }
}
