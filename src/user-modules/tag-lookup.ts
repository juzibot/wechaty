import type { payloads } from '@juzi/wechaty-puppet'
import type { WechatyInterface } from '../wechaty/mod.js'
import type { TagInterface } from './tag.js'
import type { TagGroupInterface } from './tag-group.js'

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
  ready: Promise<Target>
  invalidated?: boolean
}

const sessions = new WeakMap<object, Map<string, PendingRead>>()

export function resetTagReads (bot: object): void {
  sessions.delete(bot)
}

// Detach both ways: new callers cannot join, and old replies cannot fill the pool.
export function forgetTagRead (target: Target, kind: 'tag' | 'group'): void {
  const session = sessions.get(target.wechaty)
  const key = kind + ':' + target.id
  const pending = session?.get(key)
  if (pending) {
    pending.invalidated = true
    session?.delete(key)
  }
}

function readsFor (bot: object): Map<string, PendingRead> {
  let reads = sessions.get(bot)
  if (!reads) {
    reads = new Map()
    sessions.set(bot, reads)
  }
  return reads
}

// A snapshot stays private until its caller explicitly refreshes it.
function createSnapshot (target: Target, kind: 'tag' | 'group', session: Map<string, PendingRead>) {
  const { wechaty, id } = target
  const Tag = kind === 'tag' ? wechaty.Tag : wechaty.TagGroup
  const snapshot = new Tag(id)
  const checkSession = () => {
    if (sessions.get(wechaty) !== session) throw new Error('Tag sync cancelled by session change')
  }
  snapshot.sync = async () => {
    checkSession()
    const pooled = Tag.pool.get(id)
    if (kind === 'tag') await wechaty.puppet.tagPayloadDirty(id)
    else await wechaty.puppet.tagGroupPayloadDirty(id)
    checkSession()
    forgetTagRead(snapshot, kind)
    try {
      snapshot.payload = kind === 'tag' ? await wechaty.puppet.tagPayload(id) : await wechaty.puppet.tagGroupPayload(id)
    } catch (error) {
      wechaty.emitError(error)
      throw error
    }
    // Commit both values in the same turn so a later pool refresh wins.
    if (pooled && sessions.get(wechaty) === session && Tag.pool.get(id) === pooled) {
      pooled.payload = snapshot.payload
    }
  }
  return snapshot
}

export function readTagPayload (target: TagInterface, kind: 'tag'): Promise<TagInterface>
export function readTagPayload (target: TagGroupInterface, kind: 'group'): Promise<TagGroupInterface>
export function readTagPayload (target: Target, kind: 'tag' | 'group'): Promise<Target> {
  const { wechaty, id } = target
  const session = readsFor(wechaty)
  const key = kind + ':' + id
  const pending = session.get(key)
  if (pending) {
    if (pending.target === target) return pending.ready
    // The pool may have evicted the original object during the fetch.
    return pending.ready.then(result => {
      if (sessions.get(wechaty) !== session) throw new Error('Tag lookup cancelled by session change')
      if (target.isReady()) return target
      if (pending.invalidated) return result
      target.payload = result.payload
      return target
    })
  }

  const fetch = async (): Promise<Target> => {
    try {
      const payload = kind === 'tag' ? await wechaty.puppet.tagPayload(id) : await wechaty.puppet.tagGroupPayload(id)
      if (sessions.get(wechaty) !== session) throw new Error('Tag lookup cancelled by session change')
      if (target.isReady()) return target
      // An earlier caller still gets its result without waiting for sync or
      // publishing a stale name to later callers. Only load() enters the pool.
      if (read.invalidated) {
        const snapshot = createSnapshot(target, kind, session)
        snapshot.payload = payload
        return snapshot
      }
      target.payload = payload
      return target
    } catch (error) {
      if (sessions.get(wechaty) === session) wechaty.emitError(error)
      throw error
    }
  }
  const read: PendingRead = {
    target,
    ready: fetch().finally(() => {
      if (session.get(key) === read) session.delete(key)
    }),
  }
  session.set(key, read)
  return read.ready
}
