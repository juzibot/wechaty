import type { payloads } from '@juzi/wechaty-puppet'
import type { WechatyInterface } from '../wechaty/mod.js'

const MAX_READS = 8
const BATCH_SIZE = 4

type Payload = payloads.Tag | payloads.TagGroup
interface Target {
  id: string
  wechaty: WechatyInterface
  payload?: Payload
  isReady (): boolean
}

export class TagReadCancelled extends Error {}

class TagReads {

  pending = new Map<string, Promise<Payload>>()
  active = 0
  waiters: Array<(granted: boolean) => void> = []

  async acquire (): Promise<boolean> {
    if (this.active < MAX_READS) {
      this.active++
      return true
    }
    // Resume in the caller's own async context (including the puppet event epoch).
    return new Promise(resolve => this.waiters.push(resolve))
  }

  release (): void {
    const next = this.waiters.shift()
    if (next) next(true)
    else this.active--
  }

}

const bots = new WeakMap<object, TagReads>()

function readsFor (bot: object): TagReads {
  let reads = bots.get(bot)
  if (!reads) {
    reads = new TagReads()
    bots.set(bot, reads)
  }
  return reads
}

export function resetTagReads (bot: object): void {
  const reads = bots.get(bot)
  if (!reads) return
  reads.pending = new Map()
  for (const resume of reads.waiters.splice(0)) resume(false)
}

export function guardTagSession (bot: object): () => void {
  const reads = readsFor(bot)
  const session = reads.pending
  return () => {
    if (reads.pending !== session) throw new TagReadCancelled('Tag lookup cancelled by session change')
  }
}

export async function readTagPayload (target: Target, kind: 'tag' | 'group', force: boolean): Promise<void> {
  const { wechaty, id } = target
  const reads = readsFor(wechaty)
  const session = reads.pending
  const key = kind + ':' + id
  const previous = session.get(key)
  if (!previous && !force && target.isReady()) return

  const checkSession = guardTagSession(wechaty)
  const run = async (): Promise<Payload> => {
    // Invalidate after the older read has populated the puppet cache. Never
    // hold a slot while waiting for another request for the same ID.
    if (previous) await previous.catch(() => undefined)
    checkSession()
    if (!await reads.acquire()) throw new TagReadCancelled('Tag lookup cancelled while queued')
    try {
      checkSession()
      const puppet = wechaty.puppet
      if (force) {
        if (kind === 'tag') await puppet.tagPayloadDirty(id)
        else await puppet.tagGroupPayloadDirty(id)
        checkSession()
      }
      return kind === 'tag' ? await puppet.tagPayload(id) : await puppet.tagGroupPayload(id)
    } catch (e) {
      checkSession()
      wechaty.emitError(e)
      throw e
    } finally {
      reads.release()
    }
  }

  // A pool eviction can produce two different objects for one in-flight ID.
  // Share the fetch, but update each caller's own object while still current.
  let request = previous
  if (!request || force) {
    request = run()
    session.set(key, request)
  }
  try {
    const payload = await request
    checkSession()
    target.payload = payload
  } finally {
    if (session.get(key) === request) session.delete(key)
  }
}

// Keep only one small batch of promises per contact, in input order.
export async function mapTagBatch<T, R> (bot: object, items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const checkSession = guardTagSession(bot)
  const results: R[] = []
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batch = await Promise.all(items.slice(i, i + BATCH_SIZE).map(fn))
    checkSession()
    results.push(...batch)
  }
  return results
}
