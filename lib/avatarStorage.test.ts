import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const captureException = vi.fn()
vi.mock('@sentry/nextjs', () => ({ captureException: (...a: unknown[]) => captureException(...a) }))

import { removeUserAvatars, sweepOrphanedAvatars } from './avatarStorage'
import { deleteUserAccount } from './deleteUserAccount'

const GONE = '11111111-1111-4111-8111-111111111111'
const MEMBER = '22222222-2222-4222-8222-222222222222'
const UNSURE = '33333333-3333-4333-8333-333333333333'

function fake(files: string[], opts: { removeError?: unknown; profileError?: unknown } = {}) {
  let stored = [...files]
  const deleteUser = vi.fn(async () => ({ error: null }))
  const chain = {
    update: () => chain, eq: () => chain, or: () => chain,
    select: async () => ({ data: [], error: null }),
  }
  const client = {
    storage: {
      from: () => ({
        list: async (prefix: string, o: { limit: number; offset: number; search?: string }) => {
          const names = prefix
            ? stored.filter((f) => f.startsWith(`${prefix}/`)).map((f) => f.slice(prefix.length + 1))
            : [...new Set(stored.map((f) => f.split('/')[0]))]
          const hits = names.filter((n) => n.startsWith(o.search ?? '')).sort()
          return { data: hits.slice(o.offset, o.offset + o.limit).map((name) => ({ name, id: null })), error: null }
        },
        remove: async (paths: string[]) => {
          if (opts.removeError) return { data: null, error: opts.removeError }
          stored = stored.filter((f) => !paths.includes(f))
          return { data: paths, error: null }
        },
      }),
    },
    from: (table: string) =>
      table === 'profiles'
        ? { select: () => ({ in: async (_c: string, ids: string[]) =>
            opts.profileError
              ? { data: null, error: opts.profileError }
              : { data: ids.filter((i) => i === MEMBER).map((id) => ({ id })), error: null } }) }
        : chain,
    auth: { admin: {
      deleteUser,
      getUserById: async (id: string) =>
        id === GONE
          ? { data: { user: null }, error: { status: 404 } }
          : { data: { user: null }, error: { status: 500 } },
    } },
  } as unknown as SupabaseClient
  return { client, left: () => stored, deleteUser }
}

beforeEach(() => {
  captureException.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('removeUserAvatars', () => {
  it('removes folder files and older root-level files, and nobody else’s', async () => {
    const f = fake([`${GONE}/1.jpg`, `${GONE}/2.jpg`, `${GONE}-3.jpg`, `${MEMBER}/1.jpg`, `${MEMBER}-2.jpg`])
    expect(await removeUserAvatars(f.client, GONE)).toBe(3)
    expect(f.left()).toEqual([`${MEMBER}/1.jpg`, `${MEMBER}-2.jpg`])
  })

  it('pages past the first 100 files', async () => {
    const f = fake(Array.from({ length: 230 }, (_, i) => `${GONE}/${i}.jpg`))
    expect(await removeUserAvatars(f.client, GONE)).toBe(230)
    expect(f.left()).toEqual([])
  })

  it('refuses anything that is not a user id', async () => {
    const f = fake([`${MEMBER}/1.jpg`])
    await expect(removeUserAvatars(f.client, '')).rejects.toThrow()
    expect(f.left()).toHaveLength(1)
  })
})

describe('sweepOrphanedAvatars', () => {
  it('removes only photos whose account the auth server says is gone', async () => {
    const f = fake([`${GONE}/1.jpg`, `${MEMBER}/1.jpg`, `${UNSURE}/1.jpg`, 'not-a-user.jpg'])
    expect(await sweepOrphanedAvatars(f.client)).toBe(1)
    expect(f.left()).toEqual([`${MEMBER}/1.jpg`, `${UNSURE}/1.jpg`, 'not-a-user.jpg'])
  })

  it('removes nothing when profiles cannot be read', async () => {
    const f = fake([`${GONE}/1.jpg`], { profileError: { message: 'down' } })
    expect(await sweepOrphanedAvatars(f.client)).toBe(0)
    expect(f.left()).toHaveLength(1)
    expect(captureException).toHaveBeenCalled()
  })
})

describe('deleteUserAccount photos', () => {
  it('removes the photos after deleting the account', async () => {
    const f = fake([`${GONE}/1.jpg`])
    await deleteUserAccount(f.client, GONE)
    expect(f.deleteUser).toHaveBeenCalledWith(GONE)
    expect(f.left()).toEqual([])
  })

  it('still succeeds, and reports it, when Storage fails', async () => {
    const f = fake([`${GONE}/1.jpg`], { removeError: new Error('storage down') })
    await expect(deleteUserAccount(f.client, GONE)).resolves.toBeUndefined()
    expect(captureException).toHaveBeenCalled()
  })
})
