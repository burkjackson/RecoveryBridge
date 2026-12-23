'use client'

import { useState, useEffect, useRef, Suspense } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useRouter, useSearchParams } from 'next/navigation'
import Image from 'next/image'
import { Heading2, Heading4, Body16 } from '@/components/ui/Typography'
import { SkeletonRoleCard } from '@/components/Skeleton'
import ErrorState from '@/components/ErrorState'
import Footer from '@/components/Footer'
import NotificationSettings from '@/components/NotificationSettings'
import AvailableListeners from '@/components/AvailableListeners'
import PeopleSeeking from '@/components/PeopleSeeking'
import NoticeBanner from '@/components/NoticeBanner'
import type { Profile, PrivateProfileFields, SessionWithUserName, ProfileUpdateData, FavoriteWithProfile } from '@/lib/types/database'
import { TIME, NOTIFICATION } from '@/lib/constants'
import { normalizeFavorites } from '@/lib/favorites'
import { getActiveBlock, type ActiveBlock } from '@/lib/blocks'
import { syncSessionRoleStates } from '@/lib/sessionState'
import { startDirectConnect } from '@/lib/directConnect'
import { getMutedUserIds } from '@/lib/mutes'
import { getBusyListenerIds } from '@/lib/busyListeners'
import ThemeToggle from '@/components/ThemeToggle'
import { signOutAndCleanUp } from '@/lib/signOut'
import { ensurePushSubscriptionSaved } from '@/lib/pushNotifications'

// Shape of the session rows returned by the two queries below, which embed
// both participants' profiles.
interface SessionRowWithProfiles {
  id: string
  status: 'active' | 'ended'
  created_at: string
  ended_at: string | null
  listener_id: string
  seeker_id: string
  listener: { id: string; display_name: string } | null
  seeker: { id: string; display_name: string } | null
}

function DashboardContent() {
  const [profile, setProfile] = useState<Profile | null>(null)
  const [loading, setLoading] = useState(true)
  const [activeSessions, setActiveSessions] = useState<SessionWithUserName[]>([])
  const [recentSessions, setRecentSessions] = useState<SessionWithUserName[]>([])
  const [availableListenerCount, setAvailableListenerCount] = useState(0)
  const [favorites, setFavorites] = useState<FavoriteWithProfile[]>([])
  // Always-available favorites who are mid-chat (migration 069): shown, but not connectable.
  const [busyFavoriteIds, setBusyFavoriteIds] = useState<Set<string>>(new Set())
  const [connectingFavorite, setConnectingFavorite] = useState<string | null>(null)
  const [activeBlock, setActiveBlock] = useState<ActiveBlock | null>(null)
  const [error, setError] = useState<{ show: boolean; message: string; action?: () => void }>({ show: false, message: '' })
  const [nudgeDismissed, setNudgeDismissed] = useState(false)
  const [trainingBannerDismissed, setTrainingBannerDismissed] = useState(false)
  const [showTrainingComplete, setShowTrainingComplete] = useState(false)
  const [recentOpen, setRecentOpen] = useState(false)
  const [showOfflineConfirm, setShowOfflineConfirm] = useState(false)
  const [showPostChatBanner, setShowPostChatBanner] = useState(false)
  const [postChatFeeling, setPostChatFeeling] = useState<'good' | 'struggling' | null>(null)
  const postChatFeelingRef = useRef<'good' | 'struggling' | null>(null)
  const profileRef = useRef<Profile | null>(null)
  const searchParams = useSearchParams()
  const lastNotifyTimestampRef = useRef<number>(0)
  const notifyCountRef = useRef<number>(0)
  // Mirrors notifyCountRef >= MAX_RENOTIFY_COUNT in state so the "Finding you
  // a listener" card can actually re-render once re-notifies run out — the
  // ref alone never triggers a render. See the "Usually under 2 minutes"
  // copy below, which used to stay up forever (review item #21).
  const [renotifiesExhausted, setRenotifiesExhausted] = useState(false)
  const router = useRouter()
  const supabase = createClient()

  // Keep profileRef in sync for use in realtime callbacks
  useEffect(() => {
    profileRef.current = profile
  }, [profile])

  // Re-save this device's push subscription if its server row is missing
  // (after a sign-out on this device, or an endpoint rotation). Used to only
  // run on Profile, so a listener who never opened Profile again stayed
  // unreachable while their settings still said "Enabled".
  useEffect(() => {
    if (profile?.id) void ensurePushSubscriptionSaved(supabase, profile.id)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per signed-in user; supabase is recreated each render here
  }, [profile?.id])

  // Restore re-notification tracking state from sessionStorage on mount
  useEffect(() => {
    try {
      const storedTs = sessionStorage.getItem(NOTIFICATION.STORAGE_KEY_LAST_NOTIFY)
      const storedCount = sessionStorage.getItem(NOTIFICATION.STORAGE_KEY_NOTIFY_COUNT)
      if (storedTs) lastNotifyTimestampRef.current = parseInt(storedTs, 10)
      if (storedCount) {
        notifyCountRef.current = parseInt(storedCount, 10)
        setRenotifiesExhausted(notifyCountRef.current >= NOTIFICATION.MAX_RENOTIFY_COUNT)
      }
    } catch {
      // sessionStorage may not be available
    }
  }, [])

  // Show post-chat check-in banner for seekers returning from a session.
  // Only auto-dismiss if the user hasn't selected 'struggling' — never dismiss
  // while they're reading crisis resources.
  useEffect(() => {
    if (searchParams.get('postChat') === 'true') {
      setShowPostChatBanner(true)
      setPostChatFeeling(null)
      postChatFeelingRef.current = null
      const timer = setTimeout(() => {
        if (postChatFeelingRef.current !== 'struggling') {
          setShowPostChatBanner(false)
        }
      }, 8000)
      return () => clearTimeout(timer)
    }
  }, [searchParams])

  useEffect(() => {
    if (searchParams.get('trainingComplete') === 'true') {
      setShowTrainingComplete(true)
      const timer = setTimeout(() => setShowTrainingComplete(false), 6000)
      return () => clearTimeout(timer)
    }
  }, [searchParams])

  useEffect(() => {
    loadProfile()
    loadActiveSessions()
    loadRecentSessions()
    loadFavorites()

    // Subscribe to new sessions
    const channel = supabase
      .channel('sessions-changes')
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'sessions'
        },
        (payload) => {
          loadActiveSessions()
          // Auto-navigate to chat when a session is created involving me
          const newSession = payload.new as Record<string, unknown>
          const myId = profileRef.current?.id
          if (
            newSession.status === 'active' &&
            (newSession.seeker_id === myId || newSession.listener_id === myId)
          ) {
            router.push(`/chat/${newSession.id}`)
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'sessions'
        },
        () => {
          loadActiveSessions()
          loadRecentSessions()
        }
      )
      .subscribe()

    return () => {
      supabase.removeChannel(channel)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once on mount; the loaders it calls are stable for the life of the component
  }, [])

  // Heartbeat system: Send "I'm still here" signal every 30 seconds when available or requesting
  // Also checks if re-notification is needed when in requesting state
  useEffect(() => {
    if (!profile || (profile.role_state !== 'available' && profile.role_state !== 'requesting')) {
      return
    }

    // Send initial heartbeat immediately
    sendHeartbeat()

    // Then send heartbeat at regular intervals (and check re-notification for seekers)
    const heartbeatInterval = setInterval(() => {
      sendHeartbeat()
      if (profileRef.current?.role_state === 'requesting') {
        checkAndRenotify()
      }
    }, TIME.HEARTBEAT_INTERVAL_MS)

    return () => {
      clearInterval(heartbeatInterval)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed on profile?.role_state — adding the callbacks would tear down and rebuild this on every render
  }, [profile?.role_state])

  // Session poll: while seeker is requesting, poll every 2s for an active session.
  // This is a reliable fallback alongside the realtime subscription — Supabase
  // realtime postgres_changes can miss INSERT events if RLS filters the payload
  // before it reaches the subscriber.
  useEffect(() => {
    if (profile?.role_state !== 'requesting') return

    async function checkForSession() {
      if (profileRef.current?.role_state !== 'requesting') return
      try {
        // order+limit(1): maybeSingle() ERRORS if multiple rows match, and that
        // error was silently swallowed — a seeker with duplicate active sessions
        // never auto-navigated. Take the newest session instead.
        const { data: activeSession } = await supabase
          .from('sessions')
          .select('id')
          .eq('seeker_id', profileRef.current.id)
          .eq('status', 'active')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()

        if (activeSession) {
          router.push(`/chat/${activeSession.id}`)
        }
      } catch {
        // Silent — don't disrupt the seeker experience if poll fails
      }
    }

    // Check immediately, then every 2 seconds
    checkForSession()
    const pollInterval = setInterval(checkForSession, 2000)

    return () => clearInterval(pollInterval)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed on profile?.role_state — adding the callbacks would tear down and rebuild this on every render
  }, [profile?.role_state])

  // Listener-side poll: while available, poll every 2s for a seeker who connected
  // directly (e.g. via the Connect button on Available Listeners or via Favorites).
  // Realtime INSERT events are filtered by RLS before reaching the subscriber, so
  // polling is the reliable fallback.
  useEffect(() => {
    if (profile?.role_state !== 'available') return

    async function checkForListenerSession() {
      if (profileRef.current?.role_state !== 'available') return
      try {
        // order+limit(1): two seekers can direct-connect to the same listener,
        // and maybeSingle() errors (silently) on multiple rows — take the newest
        const { data: activeSession } = await supabase
          .from('sessions')
          .select('id')
          .eq('listener_id', profileRef.current.id)
          .eq('status', 'active')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()

        if (activeSession) {
          router.push(`/chat/${activeSession.id}`)
        }
      } catch {
        // Silent
      }
    }

    // Check immediately, then every 2 seconds
    checkForListenerSession()
    const pollInterval = setInterval(checkForListenerSession, 2000)

    return () => clearInterval(pollInterval)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed on profile?.role_state — adding the callbacks would tear down and rebuild this on every render
  }, [profile?.role_state])

  async function sendHeartbeat() {
    if (!profile || (profile.role_state !== 'available' && profile.role_state !== 'requesting')) {
      return
    }

    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) return

      await fetch('/api/heartbeat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ userId: profile.id })
      })
    } catch (error) {
      console.error('Failed to send heartbeat:', error)
    }
  }

  async function checkAndRenotify() {
    if (!profileRef.current || profileRef.current.role_state !== 'requesting') return

    const now = Date.now()
    const elapsed = now - lastNotifyTimestampRef.current

    // Not enough time has passed since last notification
    if (elapsed < TIME.RENOTIFY_DELAY_MS) return

    // Already sent max re-notifications
    if (notifyCountRef.current >= NOTIFICATION.MAX_RENOTIFY_COUNT) return

    // Check if seeker already has an active session (a listener connected)
    try {
      const { data: activeSession } = await supabase
        .from('sessions')
        .select('id')
        .eq('seeker_id', profileRef.current.id)
        .eq('status', 'active')
        .limit(1)
        .maybeSingle()

      if (activeSession) return // Already connected, no need to re-notify

      // Send re-notification
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) return

      await fetch('/api/notifications/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`
        },
        body: JSON.stringify({
          seekerId: profileRef.current.id,
          isRenotification: true
        })
      })

      // Update tracking state
      lastNotifyTimestampRef.current = now
      notifyCountRef.current += 1
      if (notifyCountRef.current >= NOTIFICATION.MAX_RENOTIFY_COUNT) setRenotifiesExhausted(true)

      // Persist to sessionStorage
      try {
        sessionStorage.setItem(NOTIFICATION.STORAGE_KEY_LAST_NOTIFY, String(now))
        sessionStorage.setItem(NOTIFICATION.STORAGE_KEY_NOTIFY_COUNT, String(notifyCountRef.current))
      } catch {
        // sessionStorage may not be available
      }
    } catch (error) {
      console.error('Re-notification check failed:', error)
    }
  }

  async function loadProfile() {
    try {
      // Use getSession() instead of getUser() for better browser navigation support
      const { data: { session } } = await supabase.auth.getSession()
      let user = session?.user

      if (!user) {
        // Try refreshing the session before redirecting
        const { data: { session: refreshedSession } } = await supabase.auth.refreshSession()
        user = refreshedSession?.user
        
        if (!user) {
          router.push('/login')
          return
        }
      }

      // Sensitive columns have SELECT revoked for a plain client query
      // (migration 040); NotificationSettings below needs quiet hours and
      // the two notification-category flags, so pull those from
      // get_my_private_profile() and merge. is_admin is separately
      // not-client-readable at all (migration 059) — get_my_admin_status()
      // is the only way to learn the caller's own value.
      const [{ data: publicData, error: publicError }, { data: privateData, error: privateError }, { data: isAdmin }, block] = await Promise.all([
        supabase
          .from('profiles')
          .select('id, display_name, bio, tagline, role_state, tags, avatar_url, user_role, last_heartbeat_at, always_available, listener_training_completed_at, created_at, updated_at')
          .eq('id', user.id)
          .single(),
        supabase.rpc('get_my_private_profile').single(),
        supabase.rpc('get_my_admin_status'),
        getActiveBlock(supabase, user.id),
      ])

      if (publicError) throw publicError
      if (privateError) throw privateError
      setProfile({
        ...publicData,
        ...(privateData as PrivateProfileFields | null),
        is_admin: !!isAdmin,
        email: user.email,
      } as Profile)
      // A blocked user still sees the dashboard (it's the only place to go),
      // but the role buttons are swapped for an explanation and setRoleState
      // itself refuses — this is belt-and-suspenders, migration 041 enforces
      // it in the database regardless of what the client does.
      setActiveBlock(block)
    } catch (error) {
      console.error('Error loading profile:', error)
    } finally {
      setLoading(false)
    }
  }

  async function loadActiveSessions() {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.user) return
      const user = session.user

      // Get active sessions with both users' display names in a single query
      const { data: sessions, error } = await supabase
        .from('sessions')
        .select(`
          id, status, created_at, listener_id, seeker_id,
          listener:profiles!sessions_listener_id_fkey(id, display_name),
          seeker:profiles!sessions_seeker_id_fkey(id, display_name)
        `)
        .eq('status', 'active')
        .or(`listener_id.eq.${user.id},seeker_id.eq.${user.id}`)

      if (error) throw error

      const sessionsWithNames = (sessions || []).map((session) => {
        const row = session as unknown as SessionRowWithProfiles
        const otherUser = row.listener_id === user.id ? row.seeker : row.listener
        return {
          ...row,
          // The embeds are non-inner joins, so RLS can return null here —
          // see the note in CLAUDE.md about guarding embedded profiles.
          otherUserName: otherUser?.display_name || 'User'
        }
      })

      setActiveSessions(sessionsWithNames)
    } catch (error) {
      console.error('Error loading sessions:', error)
    }
  }

  async function loadRecentSessions() {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.user) return
      const user = session.user

      const { data: sessions, error } = await supabase
        .from('sessions')
        .select(`
          id, status, created_at, ended_at, listener_id, seeker_id,
          listener:profiles!sessions_listener_id_fkey(id, display_name),
          seeker:profiles!sessions_seeker_id_fkey(id, display_name)
        `)
        .eq('status', 'ended')
        .or(`listener_id.eq.${user.id},seeker_id.eq.${user.id}`)
        .order('ended_at', { ascending: false })
        .limit(5)

      if (error) throw error

      const sessionsWithNames = (sessions || []).map((session) => {
        const row = session as unknown as SessionRowWithProfiles
        const otherUser = row.listener_id === user.id ? row.seeker : row.listener
        return {
          ...row,
          // The embeds are non-inner joins, so RLS can return null here —
          // see the note in CLAUDE.md about guarding embedded profiles.
          otherUserName: otherUser?.display_name || 'User'
        }
      })

      setRecentSessions(sessionsWithNames)
    } catch (error) {
      console.error('Error loading recent sessions:', error)
    }
  }

  async function loadFavorites() {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.user) return

      const { data, error } = await supabase
        .from('user_favorites')
        .select(`
          id,
          user_id,
          favorite_user_id,
          created_at,
          favorite_profile:profiles!user_favorites_favorite_user_id_fkey(
            display_name,
            bio,
            tagline,
            avatar_url,
            role_state,
            always_available,
            last_heartbeat_at,
            tags,
            user_role
          )
        `)
        .eq('user_id', session.user.id)
        .order('created_at', { ascending: false })

      if (error) throw error
      // normalizeFavorites drops rows whose profile the viewer can't read under
      // RLS (e.g. the favorited listener is offline) — a null favorite_profile
      // would otherwise crash the dashboard render.
      const normalized = normalizeFavorites(data)

      // Also drop anyone muted-or-muting this user — see lib/mutes.ts. A
      // mute doesn't remove the favorite row itself, it just stops this
      // person from showing up as a connect option; the trigger would
      // reject the session anyway if this list were stale.
      const [mutedIds, busyIds] = await Promise.all([
        getMutedUserIds(supabase, session.user.id),
        getBusyListenerIds(supabase),
      ])
      setFavorites(normalized.filter((f) => !mutedIds.has(f.favorite_user_id)))
      setBusyFavoriteIds(busyIds)
    } catch (error) {
      console.error('Error loading favorites:', error)
    }
  }

  async function connectWithFavorite(favoriteUserId: string) {
    if (connectingFavorite || !profile) return
    setConnectingFavorite(favoriteUserId)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.user) return

      // startDirectConnect covers the block check, the existing-session
      // rejoin/fallback, the "direct connect" push, and the role_state sync
      // that this path used to skip (see Known Issue #43) — all in one call.
      const result = await startDirectConnect(supabase, { seekerId: profile.id, listenerId: favoriteUserId })

      if (result.kind === 'blocked') {
        setError({ show: true, message: 'Your account is currently restricted from starting sessions.' })
        return
      }
      if (result.kind === 'error') {
        throw new Error(result.message)
      }

      router.push(`/chat/${result.id}`)
    } catch (error) {
      console.error('Error connecting with favorite:', error)
      setError({
        show: true,
        message: 'We couldn\'t connect you right now. Please try again in a moment.',
        action: () => connectWithFavorite(favoriteUserId)
      })
    } finally {
      setConnectingFavorite(null)
    }
  }

  async function endAllActiveSessions() {
    if (!profile) return

    try {
      // End all active sessions where user is either listener or seeker
      const { data: endedSessions, error } = await supabase
        .from('sessions')
        .update({ status: 'ended', ended_at: new Date().toISOString() })
        .eq('status', 'active')
        .or(`listener_id.eq.${profile.id},seeker_id.eq.${profile.id}`)
        .select('id')

      if (error) throw error

      // Move the other participant's role_state the same way the chat page
      // does on a normal end — RLS only lets this client write its own
      // profile row, so the counterpart's half has to go through the server
      // route. Best-effort: signing out must never hang on this.
      await Promise.all(
        (endedSessions ?? []).map((session) => syncSessionRoleStates(supabase, session.id, 'end'))
      )
    } catch (error) {
      console.error('Error ending sessions:', error)
    }
  }

  async function handleSignOut() {
    await signOutAndCleanUp(supabase)
    router.push('/')
  }

  // Called when listener clicks the "I'm Here To Listen" button.
  // If they're available and want to go offline, check if any seekers are waiting first.
  async function handleListenerToggle() {
    // Require listener training before anyone can go available to listen.
    // Seekers who skipped training during onboarding complete it just-in-time here.
    if (profile && profile.role_state !== 'available' && !profile.listener_training_completed_at) {
      router.push('/training')
      return
    }

    if (profile?.role_state === 'available') {
      // Check for seekers currently in requesting state
      try {
        const { count } = await supabase
          .from('profiles')
          .select('id', { count: 'exact', head: true })
          .eq('role_state', 'requesting')
          .neq('id', profile.id)

        if (count && count > 0) {
          // Seekers are waiting — ask the listener to confirm before going offline
          setShowOfflineConfirm(true)
          return
        }
      } catch {
        // If the check fails, allow the toggle to proceed normally
      }

      setRoleState('offline')
    } else {
      setRoleState('available')
    }
  }

  async function setRoleState(newState: Profile['role_state']) {
    if (!profile) return
    if (activeBlock && (newState === 'available' || newState === 'requesting')) {
      setError({ show: true, message: 'Your account is currently restricted from starting sessions.' })
      return
    }

    try {
      // End sessions before going offline, not after: ending an accepted
      // session puts its listener back to 'available', which would undo the
      // 'offline' written below. Same order as lib/signOut.ts.
      if (newState === 'offline') {
        await endAllActiveSessions()
      }

      // Set heartbeat timestamp when going available or requesting
      const updateData: ProfileUpdateData = { role_state: newState }
      if (newState === 'available' || newState === 'requesting') {
        updateData.last_heartbeat_at = new Date().toISOString()
      }

      const { error } = await supabase
        .from('profiles')
        .update(updateData)
        .eq('id', profile.id)

      if (error) throw error

      // Only update local state after DB confirms — prevents stale UI on failure
      setProfile({ ...profile, role_state: newState })

      // If leaving requesting state, clear re-notification tracking
      if (newState !== 'requesting') {
        lastNotifyTimestampRef.current = 0
        notifyCountRef.current = 0
        setRenotifiesExhausted(false)
        try {
          sessionStorage.removeItem(NOTIFICATION.STORAGE_KEY_LAST_NOTIFY)
          sessionStorage.removeItem(NOTIFICATION.STORAGE_KEY_NOTIFY_COUNT)
        } catch {
          // sessionStorage may not be available
        }
      }

      // If requesting support, send notifications to available listeners
      // Seeker stays on dashboard — auto-navigates to chat when a listener connects
      if (newState === 'requesting') {
        try {
          const { data: { session } } = await supabase.auth.getSession()
          if (!session) {
            console.error('No session found for notification')
            return
          }

          await fetch('/api/notifications/send', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${session.access_token}`
            },
            // Favourites are resolved server-side — the client list is
            // RLS-filtered and silently omits offline favourites.
            body: JSON.stringify({ seekerId: profile.id })
          })

          // Record notification timestamp for re-notification tracking
          const now = Date.now()
          lastNotifyTimestampRef.current = now
          notifyCountRef.current = 0
          setRenotifiesExhausted(false)
          try {
            sessionStorage.setItem(NOTIFICATION.STORAGE_KEY_LAST_NOTIFY, String(now))
            sessionStorage.setItem(NOTIFICATION.STORAGE_KEY_NOTIFY_COUNT, '0')
          } catch {
            // sessionStorage may not be available
          }
        } catch (notifError) {
          console.error('Failed to send notifications:', notifError)
          // Don't block the user flow if notifications fail
        }
      }
    } catch (error) {
      console.error('Error updating role state:', error)
      setError({
        show: true,
        message: 'We couldn\'t update your status right now. Please try again in a moment.',
        action: () => setRoleState(newState)
      })
    }
  }

  if (loading) {
    return (
      <main id="main-content" className="min-h-screen p-4 sm:p-6 bg-[#F8F9FA] dark:bg-gray-900">
        <div className="max-w-6xl mx-auto">
          {/* Header skeleton */}
          <div className="mb-6 sm:mb-8">
            <div className="flex gap-4 items-start mb-4">
              <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-full bg-gray-200 dark:bg-gray-600 animate-pulse flex-shrink-0" />
              <div className="flex-1 space-y-2">
                <div className="h-7 bg-gray-200 dark:bg-gray-600 rounded animate-pulse w-48 sm:w-64" />
                <div className="h-4 bg-gray-200 dark:bg-gray-600 rounded animate-pulse w-32 sm:w-48" />
              </div>
            </div>
          </div>

          {/* Role cards skeleton */}
          <div className="grid sm:grid-cols-2 gap-3 sm:gap-4" role="status" aria-label="Loading dashboard">
            <SkeletonRoleCard />
            <SkeletonRoleCard />
          </div>
        </div>
      </main>
    )
  }

  // Consolidate banners into a single prioritized slot so users never face a
  // stack of competing colored banners. Highest priority shows; lower-priority
  // ones surface once the higher one is dismissed or resolved.
  const profileIncomplete = !!(
    profile &&
    !(profile.user_role && profile.bio && profile.tags && profile.tags.length > 0 && profile.avatar_url)
  )
  const activeBanner: 'error' | 'postChat' | 'trainingComplete' | 'training' | 'profile' | null =
    error.show ? 'error'
    : showPostChatBanner ? 'postChat'
    : showTrainingComplete ? 'trainingComplete'
    : profile && !profile.listener_training_completed_at && !trainingBannerDismissed ? 'training'
    : profile && !nudgeDismissed && profileIncomplete ? 'profile'
    : null

  return (
    <main id="main-content" className="min-h-screen p-4 sm:p-6 bg-[#F8F9FA] dark:bg-gray-900">
      <div className="max-w-6xl mx-auto">
        {/* Header */}
        <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-lg p-6 mb-6 sm:mb-8 border border-rb-gray/10">
          {/* Top Navigation Bar */}
          <div className="flex justify-between items-center mb-6">
            {/* Left: Logo */}
{/* eslint-disable-next-line @next/next/no-img-element -- intrinsically sized
                logo from /public; next/image wants fixed dimensions, which fights the
                responsive sizing used here */}
            <img
              src="/logo-icon.png"
              alt="RecoveryBridge"
              className="h-10 sm:h-12 w-auto"
            />

            {/* Right: Theme toggle + Sign Out */}
            <div className="flex items-center gap-2">
              <ThemeToggle />
              <button
                onClick={handleSignOut}
                className="min-h-[44px] px-4 sm:px-6 py-2 sm:py-2.5 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 rounded-full text-sm font-semibold hover:bg-gray-100 dark:hover:bg-gray-700 transition-all whitespace-nowrap"
              >
                Sign Out
              </button>
            </div>
          </div>

          {/* Welcome Section */}
          <div className="flex gap-3 items-start mb-4">
            {/* Avatar */}
            {profile?.avatar_url && (
              <Image
                src={profile.avatar_url}
                alt={profile.display_name}
                width={80}
                height={80}
                className="w-14 h-14 sm:w-20 sm:h-20 rounded-full object-cover border-4 border-rb-blue flex-shrink-0 shadow-md"
              />
            )}
            <div className="flex-1 min-w-0">
              <Heading2 className="break-words mb-1">Welcome back, {profile?.display_name}!</Heading2>
              <Body16 className="text-rb-gray dark:text-gray-300 font-medium italic text-sm mb-2">"{profile?.tagline || 'Your story matters here'}"</Body16>
              {profile?.user_role && (
                <span className="inline-block px-2.5 py-0.5 rounded-full text-xs font-semibold bg-rb-blue/10 text-rb-blue dark:bg-blue-900/30 dark:text-blue-300">
                  {profile.user_role === 'person_in_recovery' && 'Person in Recovery'}
                  {profile.user_role === 'professional' && 'Allies in Long-Term Recovery'}
                  {profile.user_role === 'ally' && 'Recovery Support'}
                </span>
              )}
            </div>
          </div>
          <div className="flex gap-3 pt-4 border-t border-gray-100 dark:border-gray-700">
            <button
              onClick={() => router.push('/profile')}
              className="min-h-[44px] px-6 py-2.5 bg-gradient-to-r from-rb-blue to-rb-blue-hover text-white rounded-full text-sm font-semibold hover:shadow-lg transition-all"
            >
              Profile
            </button>
          </div>
        </div>

        {/* Messages reaching back out to this user (auto follow-up or admin note) */}
        <NoticeBanner />

        {/* Post-chat check-in banner (seekers returning from a session) */}
        {activeBanner === 'postChat' && (
          <div className={`mb-6 rounded-xl p-4 shadow-sm border ${postChatFeeling === 'struggling' ? 'bg-purple-50 dark:bg-purple-900/20 border-rb-purple/40' : 'bg-blue-50 dark:bg-blue-900/20 border-rb-blue/30 dark:border-blue-800'}`}>
            {postChatFeeling === 'good' ? (
              <div className="flex items-center gap-3">
                <span className="text-2xl flex-shrink-0" aria-hidden="true">💙</span>
                <Body16 className="font-semibold text-rb-dark dark:text-gray-100 text-sm flex-1">Glad to hear it — take care of yourself today.</Body16>
                <button
                  onClick={() => setShowPostChatBanner(false)}
                  aria-label="Dismiss"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center text-rb-gray dark:text-gray-300 hover:text-rb-dark dark:hover:text-gray-100 transition-colors flex-shrink-0"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                    <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
                  </svg>
                </button>
              </div>
            ) : postChatFeeling === 'struggling' ? (
              <div className="flex items-start gap-3">
                <span className="text-2xl flex-shrink-0" aria-hidden="true">🤝</span>
                <div className="flex-1 min-w-0">
                  <Body16 className="font-semibold text-rb-dark dark:text-gray-100 text-sm">You don't have to go through this alone.</Body16>
                  <Body16 className="text-rb-gray dark:text-gray-300 text-sm mt-1">Reach out anytime — support is available 24/7.</Body16>
                  <div className="flex flex-col gap-2 mt-3">
                    <button
                      onClick={() => { setShowPostChatBanner(false); setRoleState('requesting') }}
                      className="min-h-[44px] w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-rb-purple text-white rounded-full text-sm font-semibold hover:bg-rb-purple/90 transition-colors shadow-sm"
                    >
                      🤝 Talk to a listener again
                    </button>
                    <div className="flex flex-wrap gap-2">
                      <a href="sms:988" className="min-h-[44px] inline-flex items-center px-4 py-2 bg-white dark:bg-gray-800 border border-rb-blue text-rb-blue rounded-full text-sm font-semibold hover:bg-rb-blue-light dark:hover:bg-gray-700 transition-colors">Text 988</a>
                      <a href="tel:988" className="min-h-[44px] inline-flex items-center px-4 py-2 bg-white dark:bg-gray-800 border border-rb-blue text-rb-blue rounded-full text-sm font-semibold hover:bg-rb-blue-light dark:hover:bg-gray-700 transition-colors">Call 988</a>
                      <a href="sms:741741?&body=HOME" className="min-h-[44px] inline-flex items-center px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-rb-gray dark:text-gray-300 rounded-full text-sm font-semibold hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors">Text HOME to 741741</a>
                    </div>
                  </div>
                </div>
                <button
                  onClick={() => setShowPostChatBanner(false)}
                  aria-label="Dismiss"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center text-rb-gray dark:text-gray-300 hover:text-rb-dark dark:hover:text-gray-100 transition-colors flex-shrink-0 -mt-1 -mr-1"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                    <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
                  </svg>
                </button>
              </div>
            ) : (
              <div className="flex items-start gap-3">
                <span className="text-2xl flex-shrink-0" aria-hidden="true">💙</span>
                <div className="flex-1 min-w-0">
                  <Body16 className="font-semibold text-rb-dark dark:text-gray-100 text-sm">Thanks for connecting — how are you feeling?</Body16>
                  <div className="flex gap-3 mt-3">
                    <button
                      onClick={() => { postChatFeelingRef.current = 'good'; setPostChatFeeling('good'); setTimeout(() => setShowPostChatBanner(false), 3000) }}
                      aria-label="Feeling good"
                      className="min-h-[44px] flex items-center gap-1.5 px-4 py-2 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-full text-sm font-semibold hover:bg-green-50 hover:border-green-300 transition-colors"
                    >
                      <span aria-hidden="true">👍</span> Good
                    </button>
                    <button
                      onClick={() => { postChatFeelingRef.current = 'struggling'; setPostChatFeeling('struggling') }}
                      aria-label="Feeling like I'm struggling"
                      className="min-h-[44px] flex items-center gap-1.5 px-4 py-2 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-full text-sm font-semibold hover:bg-purple-50 hover:border-purple-300 transition-colors"
                    >
                      <span aria-hidden="true">👎</span> Struggling
                    </button>
                  </div>
                </div>
                <button
                  onClick={() => setShowPostChatBanner(false)}
                  aria-label="Dismiss"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center text-rb-gray dark:text-gray-300 hover:text-rb-dark dark:hover:text-gray-100 transition-colors flex-shrink-0 -mt-1 -mr-1"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                    <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
                  </svg>
                </button>
              </div>
            )}
          </div>
        )}

        {/* Training complete toast */}
        {activeBanner === 'trainingComplete' && (
          <div className="mb-6 flex items-center gap-3 bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 rounded-xl p-4 shadow-sm">
            <span className="text-2xl flex-shrink-0" aria-hidden="true">✅</span>
            <div className="flex-1 min-w-0">
              <Body16 className="font-semibold text-green-800 dark:text-green-200 text-sm">Training complete — thank you!</Body16>
              <Body16 className="text-green-700 dark:text-green-300 text-sm mt-0.5">You're ready to show up as a safe, empathetic listener.</Body16>
            </div>
            <button
              onClick={() => setShowTrainingComplete(false)}
              aria-label="Dismiss"
              className="min-h-[44px] min-w-[44px] flex items-center justify-center text-green-600 dark:text-green-400 hover:text-green-900 dark:hover:text-green-200 transition-colors flex-shrink-0 -mt-1 -mr-1"
            >
              <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
              </svg>
            </button>
          </div>
        )}

        {/* Listener training nudge */}
        {activeBanner === 'training' && (
          <div className="mb-6 flex items-start gap-3 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-xl p-4 shadow-sm">
            <span className="text-2xl flex-shrink-0" aria-hidden="true">🤝</span>
            <div className="flex-1 min-w-0">
              <Body16 className="font-semibold text-blue-900 dark:text-blue-200 text-sm">Complete your listener training</Body16>
              <Body16 className="text-blue-800 dark:text-blue-300 text-sm mt-0.5">RecoveryBridge is built on safe, empathetic listening. Take 5 minutes to read through our core principles before your first conversation.</Body16>
              <button
                onClick={() => router.push('/training')}
                className="mt-3 min-h-[44px] inline-flex items-center gap-1 px-5 py-2 bg-rb-blue hover:bg-rb-blue-hover text-white rounded-full text-sm font-semibold transition-colors"
              >
                Start Training →
              </button>
            </div>
            <button
              onClick={() => setTrainingBannerDismissed(true)}
              aria-label="Dismiss"
              className="min-h-[44px] min-w-[44px] flex items-center justify-center text-blue-600 dark:text-blue-400 hover:text-blue-900 dark:hover:text-blue-200 transition-colors flex-shrink-0 -mt-1 -mr-1"
            >
              <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
              </svg>
            </button>
          </div>
        )}

        {/* Profile Completeness Nudge */}
        {activeBanner === 'profile' && profile && (() => {
          const fields = [
            !!profile.user_role,
            !!profile.bio,
            !!(profile.tags && profile.tags.length > 0),
            !!profile.avatar_url,
          ]
          const completed = fields.filter(Boolean).length
          if (completed === fields.length) return null
          const pct = Math.round((completed / fields.length) * 100)
          const missing = [
            !profile.user_role && 'role',
            !profile.bio && 'bio',
            (!profile.tags || profile.tags.length === 0) && 'specialty tags',
            !profile.avatar_url && 'photo',
          ].filter(Boolean) as string[]
          const missingText = missing.length === 1
            ? missing[0]
            : missing.slice(0, -1).join(', ') + ' and ' + missing[missing.length - 1]
          return (
            <div className="mb-6 flex items-start gap-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-xl p-4 shadow-sm">
              <span className="text-2xl flex-shrink-0" aria-hidden="true">✏️</span>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 mb-1">
                  <Body16 className="font-semibold text-amber-900 dark:text-amber-200 text-sm">Your profile is {pct}% complete</Body16>
                  <div className="flex-1 h-1.5 bg-amber-200 dark:bg-amber-800 rounded-full overflow-hidden">
                    <div className="h-full bg-amber-500 rounded-full transition-all" style={{ width: `${pct}%` }} />
                  </div>
                </div>
                <Body16 className="text-amber-800 dark:text-amber-300 text-sm mt-0.5">Add your {missingText} so others can find and connect with you.</Body16>
                <button
                  onClick={() => router.push('/profile')}
                  className="mt-3 min-h-[44px] inline-flex items-center gap-1 px-5 py-2 bg-amber-500 hover:bg-amber-600 text-white rounded-full text-sm font-semibold transition-colors"
                >
                  Complete Profile →
                </button>
              </div>
              <button
                onClick={() => setNudgeDismissed(true)}
                aria-label="Dismiss"
                className="min-h-[44px] min-w-[44px] flex items-center justify-center text-amber-600 dark:text-amber-400 hover:text-amber-900 dark:hover:text-amber-200 transition-colors flex-shrink-0 -mt-1 -mr-1"
              >
                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                  <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
                </svg>
              </button>
            </div>
          )
        })()}

        {/* Error State */}
        {activeBanner === 'error' && (
          <ErrorState
            type="banner"
            message={error.message}
            onRetry={() => {
              setError({ show: false, message: '' })
              if (error.action) error.action()
            }}
          />
        )}

        {/* Role Buttons */}
        {activeBlock ? (
          <div className="mb-8 p-6 rounded-2xl border-2 border-red-200 bg-red-50 dark:bg-red-900/20 dark:border-red-800">
            <Heading4 className="text-red-700 dark:text-red-300 mb-2">Account Restricted</Heading4>
            <Body16 className="text-sm text-red-800 dark:text-red-200 mb-3">
              Your account has been restricted, so you can't offer or request support right now.
            </Body16>
            {activeBlock.reason && (
              <Body16 className="text-sm text-red-800 dark:text-red-200 mb-3">
                <strong>Reason:</strong> {activeBlock.reason}
              </Body16>
            )}
            <Body16 className="text-xs text-red-700 dark:text-red-300">
              If you believe this is a mistake, please contact support for assistance.
            </Body16>
          </div>
        ) : (
        <div className="grid sm:grid-cols-2 gap-4 mb-8" role="group" aria-label="Choose your current role">
          <button
            onClick={handleListenerToggle}
            aria-label={profile?.role_state === 'available' ? 'You are currently available to listen. Click to go offline' : 'Make yourself available to listen and support others'}
            aria-pressed={profile?.role_state === 'available'}
            className={`p-8 rounded-2xl text-center transition-all duration-200 ${
              profile?.role_state === 'available'
                ? 'bg-rb-blue-light dark:bg-gray-700 border-4 border-rb-blue shadow-lg animate-pulse-glow-blue'
                : 'bg-white dark:bg-gray-800 border-4 border-rb-blue shadow-md hover:shadow-xl hover:border-rb-blue-hover'
            }`}
            style={profile?.role_state === 'available' ? {
              boxShadow: '0 10px 25px -5px rgba(90, 122, 140, 0.3), 0 8px 10px -6px rgba(90, 122, 140, 0.2)'
            } : {}}
          >
            <Heading4 className="text-rb-blue mb-2">I'm Here To Listen</Heading4>
            <Body16 className="text-rb-gray dark:text-gray-300 text-sm mb-4">Offer support and connection to others</Body16>
            {profile?.role_state === 'available' ? (
              <div className="flex items-center justify-center gap-2 px-4 py-2 bg-white/70 dark:bg-gray-800/70 rounded-xl">
                <span className="w-2 h-2 bg-rb-blue rounded-full animate-pulse"></span>
                <Body16 className="text-sm text-rb-blue font-semibold" aria-live="polite">You're Available</Body16>
              </div>
            ) : (
              <Body16 className="text-sm text-rb-blue font-medium">Click to become available</Body16>
            )}
          </button>

          <button
            onClick={() => setRoleState(profile?.role_state === 'requesting' ? 'offline' : 'requesting')}
            aria-label={profile?.role_state === 'requesting' ? 'You are currently looking for support. Click to cancel' : 'Request support and connect with an available listener'}
            aria-pressed={profile?.role_state === 'requesting'}
            className={`p-8 rounded-2xl text-center transition-all duration-200 ${
              profile?.role_state === 'requesting'
                ? 'bg-rb-purple-light dark:bg-gray-700 border-4 border-rb-purple shadow-lg animate-pulse-glow-purple'
                : 'bg-white dark:bg-gray-800 border-4 border-rb-purple shadow-md hover:shadow-xl hover:border-rb-purple/70'
            }`}
            style={profile?.role_state === 'requesting' ? {
              boxShadow: '0 10px 25px -5px rgba(184, 169, 201, 0.4), 0 8px 10px -6px rgba(184, 169, 201, 0.3)'
            } : {}}
          >
            <Heading4 className="text-rb-purple mb-2">I Need Support</Heading4>
            <Body16 className="text-rb-gray dark:text-gray-300 text-sm mb-4">Connect with someone who understands</Body16>
            {profile?.role_state === 'requesting' ? (
              <div className="space-y-3" aria-live="polite">
                {/* Breathing animation */}
                <div className="flex items-center justify-center py-1">
                  <div className="relative flex items-center justify-center w-12 h-12">
                    <span className="absolute inset-0 rounded-full bg-rb-purple/20 animate-ping" style={{ animationDuration: '1.8s' }} aria-hidden="true" />
                    <span className="w-6 h-6 rounded-full bg-rb-purple/50" aria-hidden="true" />
                  </div>
                </div>
                {renotifiesExhausted ? (
                  <>
                    <Body16 className="text-sm text-rb-purple font-semibold">Still looking for a listener</Body16>
                    <Body16 className="text-xs text-rb-purple/80 leading-relaxed">
                      This is taking longer than usual. We&rsquo;ll keep watching for someone to come online —
                      no need to do anything.
                    </Body16>
                    <Body16 className="text-xs text-red-700 dark:text-red-300 leading-relaxed">
                      Need to talk to someone right now? Text or call 988, or text HOME to 741741 — both free,
                      24/7. Use the crisis button in the corner to reach them directly.
                    </Body16>
                  </>
                ) : (
                  <>
                    <Body16 className="text-sm text-rb-purple font-semibold">Finding you a listener…</Body16>
                    <Body16 className="text-xs text-rb-purple/80 leading-relaxed">
                      {availableListenerCount > 0
                        ? `${availableListenerCount} listener${availableListenerCount === 1 ? '' : 's'} notified`
                        : 'Notifying all available listeners now.'}
                    </Body16>
                    <Body16 className="text-xs text-rb-gray dark:text-gray-300">Usually under 2 minutes</Body16>
                  </>
                )}
                <div className="inline-flex items-center gap-1.5 mt-1 px-3 py-1.5 rounded-full border-2 border-rb-purple/40 text-xs font-medium text-rb-purple/70">
                  <svg xmlns="http://www.w3.org/2000/svg" className="w-3 h-3 flex-shrink-0" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                    <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
                  </svg>
                  Tap to cancel request
                </div>
              </div>
            ) : (
              <Body16 className="text-sm text-rb-purple font-medium">Click to find a listener</Body16>
            )}
          </button>
        </div>
        )}

        {/* Notification Settings — surfaced early so new listeners discover push opt-in */}
        <div className="mb-4 sm:mb-6">
          <NotificationSettings profile={profile} onProfileUpdate={setProfile} />
        </div>

        {/* My Favorites */}
        {favorites.length > 0 && (
          <div className="bg-white dark:bg-gray-800 rounded-lg p-5 shadow-sm mb-6">
            <div className="flex items-center gap-2 mb-4">
              <span className="text-amber-400 text-lg">⭐</span>
              <Heading4 className="text-rb-dark dark:text-gray-100">My Favorites</Heading4>
            </div>
            <div className="space-y-2">
              {favorites.map(fav => {
                const fp = fav.favorite_profile
                // Defensive: never let a dangling favorite (deleted profile) crash render
                if (!fp) return null
                const heartbeatThreshold = new Date(Date.now() - TIME.HEARTBEAT_THRESHOLD_MS).toISOString()
                const isBusy = busyFavoriteIds.has(fav.favorite_user_id)
                const isOnline = !isBusy && (fp.always_available || (
                  fp.last_heartbeat_at !== null &&
                  fp.role_state === 'available' &&
                  fp.last_heartbeat_at >= heartbeatThreshold
                ))
                return (
                  <div key={fav.id} className="flex items-center gap-3 p-3 bg-amber-50/40 dark:bg-amber-900/10 border border-amber-100 dark:border-amber-800/40 rounded-lg">
                    {/* Avatar */}
                    {fp.avatar_url ? (
                      <Image src={fp.avatar_url} alt={fp.display_name} width={40} height={40}
                        className="w-10 h-10 rounded-full object-cover flex-shrink-0" />
                    ) : (
                      <div className="w-10 h-10 rounded-full bg-rb-blue flex items-center justify-center text-white font-bold text-sm flex-shrink-0">
                        {fp.display_name.charAt(0).toUpperCase()}
                      </div>
                    )}

                    {/* Info */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <Body16 className="font-semibold text-rb-dark dark:text-gray-100 truncate">{fp.display_name}</Body16>
                        <span className={`w-2 h-2 rounded-full flex-shrink-0 ${isOnline ? 'bg-green-500' : 'bg-gray-300 dark:bg-gray-600'}`} aria-hidden="true"></span>
                      </div>
                      <Body16 className="text-sm text-rb-gray dark:text-gray-300">
                        {isOnline ? 'Available now' : isBusy ? 'In a conversation' : 'Offline'}
                      </Body16>
                    </div>

                    {/* Connect — only when seeker is requesting and favorite is online */}
                    {profile?.role_state === 'requesting' && isOnline && (
                      <button
                        onClick={() => connectWithFavorite(fav.favorite_user_id)}
                        disabled={connectingFavorite === fav.favorite_user_id}
                        aria-label={`Connect with ${fp.display_name}`}
                        className="min-h-[44px] px-4 py-2 bg-rb-blue text-white rounded-lg text-sm font-semibold hover:bg-rb-blue-hover transition-all flex-shrink-0 disabled:opacity-50"
                      >
                        {connectingFavorite === fav.favorite_user_id ? 'Connecting...' : 'Connect'}
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* People Seeking Support - only visible to available listeners */}
        {profile && (
          <PeopleSeeking
            currentUserId={profile.id}
            currentRoleState={profile.role_state}
          />
        )}

        {/* Available Listeners */}
        <AvailableListeners onCountChange={setAvailableListenerCount} currentUserId={profile?.id} currentRoleState={profile?.role_state} currentUserProfile={profile} />

        {/* Discover more listeners */}
        <div className="mb-6 text-center">
          <button
            onClick={() => router.push('/listeners')}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full border border-rb-blue/30 text-rb-blue text-sm font-semibold hover:bg-rb-blue-light dark:hover:bg-gray-800 transition-colors"
          >
            <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M18 18.72a9.094 9.094 0 003.741-.479 3 3 0 00-4.682-2.72m.94 3.198l.001.031c0 .225-.012.447-.037.666A11.944 11.944 0 0112 21c-2.17 0-4.207-.576-5.963-1.584A6.062 6.062 0 016 18.719m12 0a5.971 5.971 0 00-.941-3.197m0 0A5.995 5.995 0 0012 12.75a5.995 5.995 0 00-5.058 2.772m0 0a3 3 0 00-4.681 2.72 8.986 8.986 0 003.74.477m.94-3.197a5.971 5.971 0 00-.94 3.197M15 6.75a3 3 0 11-6 0 3 3 0 016 0zm6 3a2.25 2.25 0 11-4.5 0 2.25 2.25 0 014.5 0zm-13.5 0a2.25 2.25 0 11-4.5 0 2.25 2.25 0 014.5 0z" />
            </svg>
            Browse All Listeners
          </button>
        </div>

        {/* Active Sessions */}
        {activeSessions.length > 0 && (
          <div className="bg-white dark:bg-gray-800 rounded-lg p-6 shadow-sm mb-8">
            <Heading4 className="text-rb-dark dark:text-gray-100 mb-4">Active Conversations</Heading4>
            <div className="space-y-2" role="list" aria-label="Active chat sessions">
              {activeSessions.map((session) => (
                <button
                  key={session.id}
                  onClick={() => router.push(`/chat/${session.id}`)}
                  aria-label={`Open chat with ${session.otherUserName}`}
                  role="listitem"
                  className="w-full p-4 bg-gray-50 dark:bg-gray-700/50 rounded-lg text-left hover:bg-gray-100 dark:hover:bg-gray-700 transition-all"
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <Body16 className="font-medium text-rb-dark dark:text-gray-100 mb-1">
                        {session.otherUserName}
                      </Body16>
                      <Body16 className="text-sm text-rb-gray dark:text-gray-300">
                        Continue your conversation
                      </Body16>
                    </div>
                    <span className="text-gray-400 dark:text-gray-300">→</span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Recent Sessions — collapsible accordion */}
        {recentSessions.length > 0 && (
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm mb-8 overflow-hidden">
            <button
              onClick={() => setRecentOpen((o) => !o)}
              aria-expanded={recentOpen}
              className="w-full flex items-center justify-between px-6 py-4 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors"
            >
              <Heading4 className="text-rb-dark dark:text-gray-100">Recent Conversations</Heading4>
              <span className={`text-gray-400 dark:text-gray-300 transition-transform duration-200 ${recentOpen ? 'rotate-180' : ''}`}>
                ▾
              </span>
            </button>

            {recentOpen && (
              <div className="px-6 pb-5 space-y-2" role="list" aria-label="Recent chat sessions">
                {recentSessions.map((session) => {
                  const endedAt = session.ended_at ? new Date(session.ended_at) : null
                  const startedAt = new Date(session.created_at)
                  const durationMs = endedAt ? endedAt.getTime() - startedAt.getTime() : null
                  const durationMin = durationMs !== null ? Math.round(durationMs / 60000) : null
                  const dateLabel = endedAt
                    ? endedAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
                    : ''
                  return (
                    <div
                      key={session.id}
                      role="listitem"
                      className="w-full p-4 bg-gray-50 dark:bg-gray-700/50 rounded-lg"
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <Body16 className="font-medium text-rb-dark dark:text-gray-100 mb-0.5">
                            {session.otherUserName}
                          </Body16>
                          <Body16 className="text-sm text-rb-gray dark:text-gray-300">
                            {dateLabel}{durationMin !== null && durationMin > 0 ? ` · ${durationMin} min` : ''}
                          </Body16>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* Footer */}
        <Footer />
      </div>

      {/* Offline Confirmation Modal */}
      {showOfflineConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="offline-confirm-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
        >
          {/* Backdrop */}
          <div
            className="absolute inset-0 bg-black/40"
            onClick={() => setShowOfflineConfirm(false)}
            aria-hidden="true"
          />

          {/* Modal card */}
          <div className="relative bg-white dark:bg-gray-800 rounded-2xl shadow-2xl max-w-sm w-full p-6">
            <div className="text-center mb-5">
              <span className="text-4xl block mb-3" aria-hidden="true">🙏</span>
              <h2 id="offline-confirm-title" className="heading-4 text-rb-dark dark:text-gray-100 mb-2">
                Someone is waiting for support
              </h2>
              <p className="text-sm text-rb-gray dark:text-gray-300 leading-relaxed">
                There are people looking for a listener right now. Are you sure you want to go offline?
              </p>
            </div>

            <div className="flex flex-col gap-3">
              {/* Primary: stay available */}
              <button
                onClick={() => setShowOfflineConfirm(false)}
                className="min-h-[48px] w-full px-6 py-3 bg-rb-blue hover:bg-rb-blue-hover text-white rounded-full text-sm font-semibold transition-colors"
                autoFocus
              >
                Stay Available
              </button>

              {/* Secondary: go offline anyway */}
              <button
                onClick={() => {
                  setShowOfflineConfirm(false)
                  setRoleState('offline')
                }}
                className="min-h-[48px] w-full px-6 py-3 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-200 rounded-full text-sm font-semibold transition-colors"
              >
                Go Offline Anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  )
}

export default function DashboardPage() {
  return (
    <Suspense>
      <DashboardContent />
    </Suspense>
  )
}
