import type { payloads } from '@juzi/wechaty-puppet'
import type { WechatyInterface } from '../wechaty/mod.js'

interface Target {
  id: string
  wechaty: WechatyInterface
  payload?: payloads.Tag | payloads.TagGroup
  isReady (): boolean
}

// Only ordinary cache misses share a read. Lists (used to detect deletions)
// and mutation events must not inherit another caller's failure or latency.
interface PendingRead {
  target: Target
  ready: Promise<void>
}

const sessions = new WeakMap<object, Map<string, PendingRead>>()

export function resetTagReads (bot: object): void {
  sessions.delete(bot)
}

// Once the puppet cache is invalidated, new callers must not join the old read.
export function forgetTagRead (target: Target, kind: 'tag' | 'group'): void {
  sessions.get(target.wechaty)?.delete(kind + ':' + target.id)
}

function readsFor (bot: object): Map<string, PendingRead> {
  let reads = sessions.get(bot)
  if (!reads) {
    reads = new Map()
    sessions.set(bot, reads)
  }
  return reads
}

export function readTagPayload (target: Target, kind: 'tag' | 'group'): Promise<void> {
  const { wechaty, id } = target
  const session = readsFor(wechaty)
  const key = kind + ':' + id
  const pending = session.get(key)
  if (pending) {
    if (pending.target === target) return pending.ready
    // The pool may have evicted the original object during the fetch.
    return pending.ready.then(() => {
      if (sessions.get(wechaty) !== session) throw new Error('Tag lookup cancelled by session change')
      if (!target.isReady()) target.payload = pending.target.payload
      return undefined
    })
  }

  const fetch = async (): Promise<void> => {
    try {
      const payload = kind === 'tag' ? await wechaty.puppet.tagPayload(id) : await wechaty.puppet.tagGroupPayload(id)
      if (sessions.get(wechaty) !== session) throw new Error('Tag lookup cancelled by session change')
      // A forced refresh can finish before the original cold read.
      if (!target.isReady()) target.payload = payload
    } catch (error) {
      if (sessions.get(wechaty) === session) wechaty.emitError(error)
      throw error
    }
  }
  const ready = fetch().finally(() => {
    if (session.get(key)?.ready === ready) session.delete(key)
  })

  session.set(key, { target, ready })
  return ready
}
