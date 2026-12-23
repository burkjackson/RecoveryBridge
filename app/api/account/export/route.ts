import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'

/** Supabase returns at most this many rows per read, with no error. */
const PAGE_SIZE = 1000
/** Ids go out in the query string, so keep the URL a sane length. */
const ID_CHUNK = 100

type PagedQuery = {
  order(column: string, options: { ascending: boolean }): {
    range(from: number, to: number): PromiseLike<{ data: unknown[] | null; error: unknown }>
  }
}

/**
 * Every row of a query, or a throw. This used to fall back to [] on an error
 * and stop at the row cap, so someone could download a partial export with
 * nothing to say it was partial.
 */
async function readAll(query: () => PagedQuery): Promise<unknown[]> {
  const rows: unknown[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await query()
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1)
    if (error) throw error
    rows.push(...(data ?? []))
    if ((data ?? []).length < PAGE_SIZE) return rows
  }
}

// Self-service data export (CCPA/GDPR access right). Returns all data tied to
// the authenticated user as a downloadable JSON file. Users get only their own
// data — auth is the user's own bearer token, never an admin action.
export async function GET(request: NextRequest) {
  try {
    // Create client per-request (consistent with all other API routes)
    const supabaseAdmin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )

    const authHeader = request.headers.get('authorization')
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null
    if (!token) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token)
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const userId = user.id

    const [
      profile,
      sessions,
      messages,
      reactions,
      feedbackGiven,
      feedbackReceived,
      favorites,
      pushSubscriptions,
      reportsFiled,
      notices,
      mutesCreated,
      queuedNotifications,
      messageEdits,
    ] = await Promise.all([
      supabaseAdmin.from('profiles').select('*').eq('id', userId).single(),
      readAll(() => supabaseAdmin.from('sessions').select('*').or(`listener_id.eq.${userId},seeker_id.eq.${userId}`)),
      readAll(() => supabaseAdmin.from('messages').select('*').eq('sender_id', userId)),
      readAll(() => supabaseAdmin.from('message_reactions').select('*').eq('user_id', userId)),
      readAll(() => supabaseAdmin.from('session_feedback').select('*').eq('from_user_id', userId)),
      readAll(() => supabaseAdmin.from('session_feedback').select('*').eq('to_user_id', userId)),
      readAll(() => supabaseAdmin.from('user_favorites').select('*').eq('user_id', userId)),
      readAll(() => supabaseAdmin.from('push_subscriptions').select('*').eq('user_id', userId)),
      readAll(() => supabaseAdmin.from('reports').select('*').eq('reporter_id', userId)),
      // Messages the platform sent to this person — the "we couldn't connect
      // you" follow-up, an admin's personal note, an announcement. Held about
      // them and readable by them in-app, so it belongs in their export.
      readAll(() => supabaseAdmin.from('user_notices').select('*').eq('user_id', userId)),
      // Only mutes THEY created, never ones against them (muted_id = userId)
      // — same reasoning as migration 053's mute-privacy fix: who muted you
      // is exactly the reporter-identity leak that closed. A self-export
      // isn't exempt from that.
      readAll(() => supabaseAdmin.from('user_mutes').select('*').eq('muter_id', userId)),
      // Notifications still sitting in the queue addressed to them
      // (thank-you notes, training nudges, check-ins, broadcasts).
      readAll(() => supabaseAdmin.from('notification_queue').select('*').eq('user_id', userId)),
      // Earlier versions of messages they edited (migration 062). Their own
      // words, so theirs to see; never the other person's edits.
      readAll(() => supabaseAdmin.from('message_edits').select('*').eq('sender_id', userId)),
    ])
    if (profile.error) throw profile.error

    // Messages sent TO this user in any of their sessions — messages.select
    // above only covers what they wrote. Session ids are already in hand
    // from the sessions query, so this is a second pass over those ids
    // rather than a join.
    const sessionIds = (sessions as { id: string }[]).map((s) => s.id)
    const messagesReceived: unknown[] = []
    for (let i = 0; i < sessionIds.length; i += ID_CHUNK) {
      const chunk = sessionIds.slice(i, i + ID_CHUNK)
      messagesReceived.push(...await readAll(() => supabaseAdmin
        .from('messages')
        .select('*')
        .in('session_id', chunk)
        .neq('sender_id', userId)))
    }

    const exportData = {
      exported_at: new Date().toISOString(),
      account: {
        id: user.id,
        email: user.email,
        created_at: user.created_at,
        metadata: user.user_metadata,
      },
      profile: profile.data ?? null,
      sessions: sessions,
      messages_sent: messages,
      messages_received: messagesReceived,
      reactions: reactions,
      feedback_given: feedbackGiven,
      feedback_received: feedbackReceived,
      favorites: favorites,
      push_subscriptions: pushSubscriptions,
      reports_filed: reportsFiled,
      messages_received_from_recoverybridge: notices,
      mutes_created: mutesCreated,
      queued_notifications: queuedNotifications,
      message_edit_history: messageEdits,
    }

    const filename = `recoverybridge-data-${new Date().toISOString().slice(0, 10)}.json`

    return new NextResponse(JSON.stringify(exportData, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    })
  } catch (err) {
    console.error('Data export error:', err)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
