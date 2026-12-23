import { describe, it, expect, vi, beforeEach } from 'vitest'

const sendPushToUser = vi.fn()
vi.mock('./serverPush', () => ({ sendPushToUser: (...a: unknown[]) => sendPushToUser(...a) }))

import { fakeSupabase, type FakeTableEntry } from './test/fakeSupabase'
import { followUpMissedConnections } from './missedConnectionFollowUp'

const ok = (data: unknown) => ({ data, error: null })
const failed = { data: null, error: { message: 'down' } }
const ignored = ok([{ id: 's1', seeker_id: 'k1', listener_id: 'l1', accepted_at: '2026-12-01T00:00:00Z' }])
const seekerWrote = { session_id: 's1', sender_id: 'k1' }

async function run(tables: Record<string, FakeTableEntry>) {
  const { client, calls } = fakeSupabase({ tables })
  await followUpMissedConnections(client, [])
  return calls.filter((c) => c.table === 'user_notices' && c.method === 'insert')
}

beforeEach(() => {
  sendPushToUser.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('followUpMissedConnections', () => {
  const base = {
    messages: ok([seekerWrote]),
    user_notices: ok([]),
    profiles: ok([]),
  }

  it('tells someone who was ignored and is gone, once', async () => {
    expect(await run({ ...base, sessions: [ignored, ok([])] })).toHaveLength(1)
    expect(sendPushToUser).toHaveBeenCalledTimes(1)
  })

  it('stays quiet when they are now in another open chat', async () => {
    expect(await run({ ...base, sessions: [ignored, ok([{ seeker_id: 'k1' }])] })).toHaveLength(0)
    expect(sendPushToUser).not.toHaveBeenCalled()
  })

  it('stays quiet while they are still waiting for someone', async () => {
    expect(await run({ ...base, sessions: [ignored, ok([])], profiles: ok([{ id: 'k1' }]) })).toHaveLength(0)
    expect(sendPushToUser).not.toHaveBeenCalled()
  })

  it('sends nothing when it cannot tell', async () => {
    expect(await run({ ...base, sessions: [ignored, failed] })).toHaveLength(0)
    expect(await run({ ...base, sessions: [ignored, ok([])], profiles: failed })).toHaveLength(0)
  })

  it('reads past the first 1,000 messages before deciding nobody replied', async () => {
    const messages = [
      ok(Array.from({ length: 1000 }, () => seekerWrote)),
      ok([{ session_id: 's1', sender_id: 'l1' }]),
    ]
    expect(await run({ ...base, sessions: [ignored, ok([])], messages })).toHaveLength(0)
  })
})
