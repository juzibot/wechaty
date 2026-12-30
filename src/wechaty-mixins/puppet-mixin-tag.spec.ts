#!/usr/bin/env -S node --no-warnings --loader ts-node/esm

import { sinon, test } from 'tstest'
import * as PUPPET from '@juzi/wechaty-puppet'
import { PuppetMock } from '@juzi/wechaty-puppet-mock'

import { PUPPET_PAYLOAD_SYNC_GAP } from '../config.js'
import { WechatyBuilder } from '../wechaty-builder.js'
import type { TagInterface } from '../user-modules/mod.js'

const { TagCreate, TagDelete, TagRename } = PUPPET.types.TagEvent
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

async function fixture () {
  const puppet = new PuppetMock() as unknown as PUPPET.impls.PuppetInterface
  const wechaty = WechatyBuilder.build({ puppet })
  await wechaty.start()

  const tagPayload = sinon.stub(puppet, 'tagPayload').callsFake(async (id: string) => ({
    id,
    name: 'original',
    type: PUPPET.types.Tag.Corporation,
  }))
  function blockFirstLookup () {
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    tagPayload.onFirstCall().callsFake(async (id: string) => {
      await blocked
      return { id, name: 'delayed', type: PUPPET.types.Tag.Corporation }
    })
    return release
  }
  return { blockFirstLookup, puppet, tagPayload, wechaty }
}

test('TagDelete delivers IDs without fetching or pooling deleted tags', async t => {
  const { puppet, tagPayload, wechaty } = await fixture()
  t.teardown(async () => { await wechaty.stop() })
  const timestamp = 1700000000000
  const idList = Array.from({ length: 2984 }, (_, i) => String(i))
  const emitTag = async (type: PUPPET.types.TagEvent, ids: string[]): Promise<TagInterface[]> => {
    const received = new Promise<TagInterface[]>(resolve => {
      wechaty.once('tag', (event, tags, date) => {
        t.equal(event, type)
        t.equal(date?.getTime(), timestamp)
        resolve(tags)
      })
    })
    puppet.emit('tag', { type, idList: ids, timestamp })
    return received
  }

  const created = await emitTag(TagCreate, [ '0' ])
  t.equal(created[0]?.name(), 'original', 'create still resolves tag details')
  const poolSize = wechaty.Tag.pool.size
  tagPayload.resetHistory()

  const deleted = await emitTag(TagDelete, idList)
  t.equal(tagPayload.callCount, 0)
  t.equal(wechaty.Tag.pool.size, poolSize, 'unknown deleted IDs do not enter the pool')
  t.same(deleted.map(tag => tag.id), idList)
  t.ok(deleted.every(tag => tag instanceof wechaty.Tag && !tag.payload), 'even cached IDs are ID-only')
})

for (const cached of [ false, true ]) {
  test(`back-to-back TagCreate and TagDelete leave the tag deleted (cached=${cached})`, async t => {
    const { puppet, tagPayload, wechaty } = await fixture()
    t.teardown(async () => { await wechaty.stop() })
    const id = 'a'
    if (cached) await wechaty.Tag.find({ id })
    tagPayload.resetHistory()

    const events: PUPPET.types.TagEvent[] = []
    const present = new Set<string>()
    wechaty.on('tag', (type, tags) => {
      events.push(type)
      for (const tag of tags) {
        if (type === TagCreate) present.add(tag.id)
        if (type === TagDelete) present.delete(tag.id)
      }
    })

    puppet.emit('tag', { type: TagCreate, idList: [ id ], timestamp: 1 })
    puppet.emit('tag', { type: TagDelete, idList: [ id ], timestamp: 2 })
    await flush()
    t.same(events, [ TagCreate, TagDelete ])
    t.notOk(present.has(id), 'the create callback must not restore a deleted tag')
    t.equal(tagPayload.callCount, cached ? 0 : 1, 'only creation may fetch details')
  })
}

test('overlapping tag batches stay ordered without delaying unrelated tags', async t => {
  const { blockFirstLookup, puppet, tagPayload, wechaty } = await fixture()
  t.teardown(async () => { await wechaty.stop() })
  const release = blockFirstLookup()
  const events: string[] = []
  wechaty.on('tag', (type, tags) => {
    events.push(`${PUPPET.types.TagEvent[type]}:${tags.map(tag => tag.id).join(',')}`)
  })
  const ids = [ 'b', 'a', 'b' ]
  puppet.emit('tag', { type: TagCreate, idList: [ 'a' ], timestamp: 1 })
  puppet.emit('tag', { type: TagDelete, idList: ids, timestamp: 2 })
  ids.length = 0 // The producer can reuse its buffer while the batch is waiting.
  puppet.emit('tag', { type: TagCreate, idList: [ 'b' ], timestamp: 3 })
  puppet.emit('tag', { type: TagDelete, idList: [ 'c' ], timestamp: 4 })
  await flush()
  t.same(events, [ 'TagDelete:c' ])
  release()
  await flush()
  t.same(events, [ 'TagDelete:c', 'TagCreate:a', 'TagDelete:b,a,b', 'TagCreate:b' ])
  t.equal(tagPayload.callCount, 2)
})

for (const { scenario, cached, delayed } of [
  { scenario: 'first sync returns the new name', cached: true, delayed: false },
  { scenario: 'no cached name and find already sees the new name', cached: false, delayed: false },
  { scenario: 'first sync still returns the cached name', cached: true, delayed: true },
]) {
  test(`TagRename followed by a bulk delete when ${scenario}`, async t => {
    const { puppet, tagPayload, wechaty } = await fixture()
    t.teardown(async () => { await wechaty.stop() })
    const clock = sinon.useFakeTimers({ toFake: [ 'setTimeout', 'clearTimeout' ] })
    t.teardown((): void => { clock.restore() })
    const id = '1'
    const ids = Array.from({ length: 2984 }, (_, i) => String(i))
    if (cached) await wechaty.Tag.find({ id })
    tagPayload.resetHistory()
    const dirty = sinon.stub(puppet, 'tagPayloadDirty').resolves()
    const updated = { id, name: 'updated', type: PUPPET.types.Tag.Corporation }
    tagPayload.resolves(updated)
    if (delayed) tagPayload.onFirstCall().resolves({ ...updated, name: 'original' })

    const events: PUPPET.types.TagEvent[] = []
    wechaty.on('tag', (type, tags) => {
      events.push(type)
      if (type === TagRename) t.equal(tags[0]?.name(), 'updated')
      if (type === TagDelete) t.same(tags.map(tag => tag.id), ids)
    })
    puppet.emit('tag', { type: TagRename, idList: [ id ], timestamp: 1 })
    puppet.emit('tag', { type: TagDelete, idList: ids, timestamp: 2 })
    await flush()
    if (delayed) {
      t.same(events, [], 'wait for the name to change before delivering either event')
      await clock.tickAsync(PUPPET_PAYLOAD_SYNC_GAP)
    }
    t.same(events, [ TagRename, TagDelete ], 'no extra retry interval after a successful sync')
    t.equal(dirty.callCount, delayed ? 2 : 1, 'only retry a stale cached name')
    t.equal(tagPayload.callCount, dirty.callCount + (cached ? 0 : 1), 'deletion performs no lookups')
  })
}

test('a failed rename releases the following delete and reports the error', async t => {
  const { puppet, wechaty } = await fixture()
  t.teardown(async () => { await wechaty.stop() })
  sinon.stub(puppet, 'tagPayloadDirty').rejects(new Error('rename failed'))
  const errors: string[] = []
  const events: PUPPET.types.TagEvent[] = []
  wechaty.on('error', error => { errors.push(error.message) })
  wechaty.on('tag', type => { events.push(type) })
  puppet.emit('tag', { type: TagRename, idList: [ 'a' ], timestamp: 1 })
  puppet.emit('tag', { type: TagDelete, idList: [ 'a' ], timestamp: 2 })
  await flush()
  t.same(errors, [ 'rename failed' ])
  t.same(events, [ TagDelete ])
})

test('a restart drops pending tag callbacks and releases their IDs', async t => {
  const { blockFirstLookup, puppet, wechaty } = await fixture()
  t.teardown(async () => { await wechaty.stop() })
  const release = blockFirstLookup()
  const timestamps: number[] = []
  wechaty.on('tag', (_type, _tags, date) => { timestamps.push(date!.getTime()) })
  puppet.emit('tag', { type: TagCreate, idList: [ 'a' ], timestamp: 1 })
  puppet.emit('tag', { type: TagDelete, idList: [ 'a' ], timestamp: 2 })
  await flush()
  await wechaty.stop()
  await wechaty.start()
  puppet.emit('tag', { type: TagDelete, idList: [ 'a' ], timestamp: 3 })
  await flush()
  t.same(timestamps, [ 3000 ], 'new run does not wait for old lookups')
  release()
  await flush()
  t.same(timestamps, [ 3000 ], 'late results do not emit into the new run')
})
