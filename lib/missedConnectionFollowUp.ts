import type { SupabaseClient } from '@supabase/supabase-js'
import { OUTREACH_COPY, TIME } from './constants'
import {
  seekersNeedingFollowUp,
  summariseSessions,
  unansweredSessions,
} from './missedConnections'
import { sendPushToUser } from './serverPush'

/** Supabase returns at most this many rows per read, with no error. */
const PAGE_SIZE = 1000

/**
 * Who wrote in each session. Paged, because a silently truncated read makes an
 * answered chat look unanswered, and that person would get the apology.
 */
async function readSenders(supabase: SupabaseClient, sessionIds: string[]) {
  const rows: { session_id: string; sender_id: string }[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('messages')
      .select('session_id, sender_id')
      .in('session_id', sessionIds)
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1)
    if (error) return { data: null, error }
    rows.push(...(data ?? []))
    if ((data ?? []).length < PAGE_SIZE) return { data: rows, error: null }
  }
}

/**
 * Which of these seekers are in an open session, or still in the queue with
 * the app open. Null if either read fails: the caller then sends nothing.
 */
async function seekersStillEngaged(
  supabase: SupabaseClient,
  seekerIds: string[]
): Promise<Set<string> | null> {
  const freshSince = new Date(Date.now() - TIME.SEEKER_DISPLAY_THRESHOLD_MS).toISOString()
  const [open, waiting] = await Promise.all([
    supabase.from('sessions').select('seeker_id').eq('status', 'active').in('seeker_id', seekerIds),
    supabase
      .from('profiles')
      .select('id')
      .eq('role_state', 'requesting')
      .gte('last_heartbeat_at', freshSince)
      .in('id', seekerIds),
  ])
  if (open.error || waiting.error) {
    console.error('[cleanup] Could not check who is still engaged; sent no follow-ups:', open.error ?? waiting.error)
    return null
  }
  return new Set([
    ...(open.data ?? []).map((r: { seeker_id: string }) => r.seeker_id),
    ...(waiting.data ?? []).map((r: { id: string }) => r.id),
  ])
}

// Reach back out to anyone who asked for support and was met with silence.
//
// There are three ways to end up here:
//
//  1. Still 'requesting' when cleanup reset them — nobody ever connected.
//  2. Connected to a listener who never typed a word. Ending that session moves
//     both participants' role_state, so these people are left 'offline' and the
//     'requesting' sweep in (1) can never see them. They were invisible: no
//     follow-up, and nothing in the admin "Couldn't Connect" list either.
//     (2) is why this was rewritten on 25 Aug 2026.
//  3. Direct-connected but the listener never accepted (migration 039, 29 Aug).
//     A pending session's seeker can't send a message at all — the restrictive
//     RLS policy sees to that — so (2)'s "wrote and got no reply" test always
//     reads false for them. Without this they'd fall out of the safety net
//     the gate was supposed to strengthen, not weaken: reached out, nobody
//     came, no follow-up, invisible in "Couldn't Connect" — the exact failure
//     mode (1) and (2) exist to catch, just via a third door.
//
// All three funnel through the same filter, which excludes anyone who had a
// real two-way conversation in the window. Apologising to someone who just
// finished talking to a listener is its own harm and was a live bug once.
//
// Best-effort and per-user isolated so one failure can't abort the cleanup run.
export async function followUpMissedConnections(
  supabase: SupabaseClient,
  staleSeekers: { id: string }[]
) {
  const since = new Date(Date.now() - TIME.MISSED_CONNECTION_LOOKBACK_MS).toISOString()

  // Sessions that ended in the window, to find people who were connected and
  // then ignored. Kept to the same lookback as everything else here.
  const { data: endedRows, error: endedError } = await supabase
    .from('sessions')
    .select('id, seeker_id, listener_id, accepted_at')
    .eq('status', 'ended')
    .gte('ended_at', since)

  if (endedError) {
    console.error('[cleanup] Could not read ended sessions; sent no follow-ups:', endedError)
    return
  }

  const endedSessions = endedRows ?? []
  let messagesById: { session_id: string; sender_id: string }[] = []
  if (endedSessions.length > 0) {
    const { data: messageRows, error: messagesError } = await readSenders(
      supabase,
      endedSessions.map((r) => r.id)
    )
    // With no message rows, every session looks unanswered, and people who
    // did get a real conversation would be sent "sorry we couldn't connect
    // you". Better to skip one round than send that.
    if (messagesError) {
      console.error('[cleanup] Could not read messages; sent no follow-ups:', messagesError)
      return
    }
    messagesById = messageRows ?? []
  }

  const summarised = summariseSessions(endedSessions, messagesById)

  // Candidates: the stale-'requesting' seekers, the seekers of any session
  // where they wrote and nobody answered, and the seekers of any direct
  // connect that ended still pending (nobody ever accepted it).
  const candidateIds = new Set(staleSeekers.map((s) => s.id))
  for (const session of unansweredSessions(summarised)) {
    if (session.seeker_id) candidateIds.add(session.seeker_id)
  }
  for (const session of endedSessions) {
    if (session.seeker_id && !session.accepted_at) candidateIds.add(session.seeker_id)
  }
  if (candidateIds.size === 0) return

  const candidates = [...candidateIds].map((id) => ({ id }))

  // Exclude anyone genuinely answered in the window — including by a *different*
  // listener after the silent one. Someone ignored at 09:54 who had a real
  // conversation at 09:56 must not receive an apology.
  const needFollowUp = seekersNeedingFollowUp(candidates, summarised)
  if (needFollowUp.length === 0) return

  // Don't say sorry twice. Unlike the 'requesting' path — where resetting the
  // state removes them from the candidate set — an ended session stays in the
  // lookback window for hours and would otherwise re-fire on every cron tick.
  const { data: alreadyToldRows, error: noticesError } = await supabase
    .from('user_notices')
    .select('user_id')
    .eq('kind', 'reconnect')
    .in('user_id', needFollowUp.map((s) => s.id))
    .gte('created_at', since)

  if (noticesError) {
    console.error('[cleanup] Could not check existing notices; sent no follow-ups:', noticesError)
    return
  }

  const alreadyTold = new Set((alreadyToldRows ?? []).map((r: { user_id: string }) => r.user_id))

  const untold = needFollowUp.filter((s) => !alreadyTold.has(s.id))
  if (untold.length === 0) return

  // Nor to someone who is being helped, or still waiting, right now. Only
  // ENDED sessions are read above, so a person ignored by one listener and
  // mid-chat with the next used to get "we couldn't connect you" during that
  // chat (5 confirmed cases by Dec 2026). If the current attempt also goes
  // nowhere, a later run picks them up once it ends.
  const stillEngaged = await seekersStillEngaged(supabase, untold.map((s) => s.id))
  if (!stillEngaged) return

  for (const seeker of untold) {
    if (stillEngaged.has(seeker.id)) continue
    try {
      await supabase.from('user_notices').insert({
        user_id: seeker.id,
        kind: 'reconnect',
        title: OUTREACH_COPY.RECONNECT_TITLE,
        body: OUTREACH_COPY.RECONNECT_BODY,
      })
      await sendPushToUser(supabase, seeker.id, {
        title: OUTREACH_COPY.RECONNECT_TITLE,
        body: OUTREACH_COPY.RECONNECT_BODY,
        url: '/dashboard',
        tag: `reconnect-${seeker.id}`,
      })
    } catch (err) {
      console.error(`[cleanup] Follow-up failed for seeker ${seeker.id?.slice(0, 8)}:`, err)
    }
  }
}
