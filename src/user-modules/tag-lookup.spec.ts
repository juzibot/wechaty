#!/usr/bin/env -S node --no-warnings --loader ts-node/esm

import { setImmediate } from 'node:timers/promises'
import { sinon, test } from 'tstest'
import * as PUPPET from '@juzi/wechaty-puppet'
import { PuppetMock } from '@juzi/wechaty-puppet-mock'

import { WechatyBuilder } from '../wechaty-builder.js'

const type = PUPPET.types.Tag.Corporation

async function startBot (teardown: (fn: () => Promise<void>) => void) {
  const puppet = new PuppetMock() as unknown as PUPPET.impls.PuppetInterface
  const bot = WechatyBuilder.build({ puppet })
  teardown(async () => { await bot.stop() })
  await bot.start()
  return bot
}

function gate () {
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  return { blocked, release }
}

test('contacts share ordinary tag and group reads only within one bot', async t => {
  const bots = await Promise.all([ startBot(t.teardown.bind(t)), startBot(t.teardown.bind(t)) ])
  await Promise.all(bots.map(async (bot, index) => {
    const name = 'bot-' + index
    const tags = sinon.stub(bot.puppet, 'tagPayload').callsFake(async (id: string) => {
      if (id === 'slow') await setImmediate()
      return { id, name, type, groupId: 'group' }
    })
    const groups = sinon.stub(bot.puppet, 'tagGroupPayload').resolves({ id: 'group', name, type })
    const contacts = [ 'first', 'second' ].map(id => {
      const contact = new bot.Contact(id)
      contact.payload = { id, tags: [ 'slow', 'fast' ] } as PUPPET.payloads.Contact
      return contact
    })
    const lists = await Promise.all(contacts.map(contact => contact.tags()))
    t.equal(tags.callCount, 2)
    for (const list of lists) {
      t.same(list.map(tag => tag.id), [ 'slow', 'fast' ])
      t.same(list.map(tag => tag.name()), [ name, name ])
    }
    const resolved = await Promise.all(lists.flat().map(tag => tag.group()))
    t.equal(groups.callCount, 1)
    t.same(resolved.map(group => group?.name()), [ name, name, name, name ])
  }))
})

test('unrelated IDs start immediately, including identical IDs of different kinds', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const { blocked, release } = gate()
  const read = async (id: string) => {
    await blocked
    return { id, name: id, type }
  }
  const tags = sinon.stub(bot.puppet, 'tagPayload').callsFake(read)
  const groups = sinon.stub(bot.puppet, 'tagGroupPayload').callsFake(read)
  const ids = Array.from({ length: 32 }, (_, i) => String(i))
  const contact = new bot.Contact('customer')
  contact.payload = { tags: ids } as PUPPET.payloads.Contact
  const results = Promise.all([ contact.tags(), ...ids.map(id => bot.TagGroup.find({ id })) ])
  await setImmediate()
  t.equal(tags.callCount, ids.length, 'no per-contact batches')
  t.equal(groups.callCount, ids.length, 'no shared queue')
  release()
  await results
})

test('a shared failure is reported once and the next lookup can retry', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const errors = sinon.spy()
  bot.on('error', errors)
  const read = sinon.stub(bot.puppet, 'tagPayload').rejects(new Error('offline'))
  const find = () => bot.Tag.find({ id: 'tag' })
  t.same(await Promise.all([ find(), find() ]), [ undefined, undefined ])
  t.equal(read.callCount, 1)
  t.equal(errors.callCount, 1)
  read.resolves({ id: 'tag', name: 'recovered', type })
  t.equal((await find())?.name(), 'recovered')
  t.equal(read.callCount, 2)
})

test('a forced refresh bypasses a cold read and its result survives a late reply', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const { blocked, release } = gate()
  const read = sinon.stub(bot.puppet, 'tagPayload').resolves({ id: 'a', name: 'new', type })
  read.onFirstCall().callsFake(async () => {
    await blocked
    return { id: 'a', name: 'old', type }
  })
  sinon.stub(bot.puppet, 'tagPayloadDirty').resolves()
  const cold = bot.Tag.find({ id: 'a' })
  const tag = bot.Tag.pool.get('a')!
  const refreshed = tag.sync()
  await setImmediate()
  t.equal(read.callCount, 2)
  t.equal(tag.name(), 'new')
  release()
  await Promise.all([ cold, refreshed ])
  t.equal(tag.name(), 'new')
})

test('cached tags and groups remain readable during a failed forced refresh', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const { blocked, release } = gate()
  bot.on('error', () => {})
  const fail = async () => {
    await blocked
    throw new Error('failed refresh')
  }
  const tagRead = sinon.stub(bot.puppet, 'tagPayload').resolves({ id: 'a', name: 'tag', type })
  const groupRead = sinon.stub(bot.puppet, 'tagGroupPayload').resolves({ id: 'a', name: 'group', type })
  sinon.stub(bot.puppet, 'tagPayloadDirty').resolves()
  sinon.stub(bot.puppet, 'tagGroupPayloadDirty').resolves()
  const tag = await bot.Tag.find({ id: 'a' })
  const group = await bot.TagGroup.find({ id: 'a' })
  tagRead.callsFake(fail)
  groupRead.callsFake(fail)
  const refreshes = Promise.allSettled([ tag!.sync(), group!.sync() ])
  await setImmediate()
  const names: string[] = []
  const lookups = Promise.all([ bot.Tag.find({ id: 'a' }), bot.TagGroup.find({ id: 'a' }) ])
    .then(items => names.push(...items.map(item => item!.name())))
  await setImmediate()
  t.same(names, [ 'tag', 'group' ])
  release()
  await lookups
  t.same((await refreshes).map(r => r.status), [ 'rejected', 'rejected' ])
})

test('a new session does not wait for or accept a previous in-flight read', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const { blocked, release } = gate()
  const read = sinon.stub(bot.puppet, 'tagGroupPayload').resolves({ id: 'a', name: 'new', type })
  read.onFirstCall().callsFake(async () => {
    await blocked
    return { id: 'a', name: 'old', type }
  })
  const previous = bot.TagGroup.find({ id: 'a' })
  bot.puppet.emit('logout', { contactId: 'bot', data: 'logout' })
  const current = bot.TagGroup.find({ id: 'a' })
  await setImmediate()
  t.equal(read.callCount, 2)
  release()
  t.equal(await previous, undefined)
  t.equal((await current)?.name(), 'new')
})

test('lists do not inherit a failing contact lookup for the same ID', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const { blocked, release } = gate()
  bot.on('error', () => {})
  sinon.stub(bot, 'isLoggedIn').get(() => true)
  bot.puppet.tagTagList = bot.puppet.tagGroupList = async () => [ 'a' ]
  const fail = async () => {
    await blocked
    throw new Error('contact lookup failed')
  }
  const tags = sinon.stub(bot.puppet, 'tagPayload').resolves({ id: 'a', name: 'tag', type })
  const groups = sinon.stub(bot.puppet, 'tagGroupPayload').resolves({ id: 'a', name: 'group', type })
  tags.onFirstCall().callsFake(fail)
  groups.onFirstCall().callsFake(fail)
  const cold = Promise.all([ bot.Tag.find({ id: 'a' }), bot.TagGroup.find({ id: 'a' }) ])
  const lists = Promise.all([ bot.Tag.list(), bot.TagGroup.list() ])
  await setImmediate()
  t.same([ tags.callCount, groups.callCount ], [ 2, 2 ])
  release()
  await cold
  t.same((await lists).map(list => list.map(item => item.id)), [ [ 'a' ], [ 'a' ] ])
})

test('a group keeps all its tags when an overlapping ordinary lookup fails', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const { blocked, release } = gate()
  bot.on('error', () => {})
  bot.puppet.tagGroupTagList = async () => [ 'a', 'b' ]
  const read = sinon.stub(bot.puppet, 'tagPayload').callsFake(async id => ({ id, name: id, type }))
  read.onFirstCall().callsFake(async () => {
    await blocked
    throw new Error('ordinary lookup failed')
  })
  const cold = bot.Tag.find({ id: 'a' })
  const list = new bot.TagGroup('group').tags()
  await setImmediate()
  t.equal(read.callCount, 3, 'both group members are read before the ordinary lookup finishes')
  release()
  t.equal(await cold, undefined)
  t.same((await list).map(tag => tag.id).sort(), [ 'a', 'b' ])
})

test('rename and delete events do not queue behind a stalled ordinary read', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const { blocked, release } = gate()
  const read = sinon.stub(bot.puppet, 'tagPayload').resolves({ id: 'a', name: 'new', type })
  read.onFirstCall().callsFake(async () => {
    await blocked
    return { id: 'a', name: 'old', type }
  })
  sinon.stub(bot.puppet, 'tagPayloadDirty').resolves()
  const cold = bot.Tag.find({ id: 'a' })
  const events: PUPPET.types.TagEvent[] = []
  bot.on('tag', event => { events.push(event) })
  const { TagRename, TagDelete } = PUPPET.types.TagEvent
  bot.puppet.emit('tag', { type: TagRename, idList: [ 'a' ], timestamp: 1 })
  bot.puppet.emit('tag', { type: TagDelete, idList: [ 'a', 'b' ], timestamp: 2 })
  await setImmediate()
  t.same(events, [ TagRename, TagDelete ])
  release()
  t.equal((await cold)?.name(), 'new')
})

test('an invalidated reply cannot mask newer tag and group names while sync is pending', async t => {
  const bot = await startBot(t.teardown.bind(t))
  bot.on('error', () => {})
  const old = gate()
  const refresh = gate()
  const newer = gate()
  const lookup = async (id: string) => {
    await newer.blocked
    return { id, name: 'current', type }
  }
  const tags = sinon.stub(bot.puppet, 'tagPayload').callsFake(lookup)
  const groups = sinon.stub(bot.puppet, 'tagGroupPayload').callsFake(lookup)
  for (const read of [ tags, groups ]) {
    read.onFirstCall().callsFake(async id => {
      await old.blocked
      return { id, name: 'old', type }
    })
    read.onSecondCall().callsFake(async id => {
      await refresh.blocked
      if (read === groups) throw new Error('failed group refresh')
      return lookup(id)
    })
  }
  sinon.stub(bot.puppet, 'tagPayloadDirty').resolves()
  sinon.stub(bot.puppet, 'tagGroupPayloadDirty').resolves()
  const find = () => Promise.all([ bot.Tag.find({ id: 'a' }), bot.TagGroup.find({ id: 'a' }) ])
  const cold = find()
  const tag = bot.Tag.pool.get('a')!
  const group = bot.TagGroup.pool.get('a')!
  const syncing = Promise.allSettled([ tag.sync(), group.sync() ])
  await setImmediate()
  const current = find()
  await setImmediate()
  t.same([ tags.callCount, groups.callCount ], [ 3, 3 ])
  old.release()
  const snapshots = await cold
  t.same(snapshots.map(item => item?.name()), [ 'old', 'old' ], 'earlier callers still get their result')
  t.same([ tag.isReady(), group.isReady() ], [ false, false ], 'old data stays out of the pool')
  newer.release()
  t.same((await current).map(item => item?.name()), [ 'current', 'current' ])
  refresh.release()
  t.same((await syncing).map(result => result.status), [ 'fulfilled', 'rejected' ])
  t.same((await find()).map(item => item?.name()), [ 'current', 'current' ])
  t.same([ tags.callCount, groups.callCount ], [ 3, 3 ], 'no retry or extra read')

  tags.resolves({ id: 'a', name: 'renamed tag', type })
  groups.resolves({ id: 'a', name: 'renamed group', type })
  await Promise.all(snapshots.map(item => item!.sync()))
  const renamed = [ 'renamed tag', 'renamed group' ]
  t.same(snapshots.map(item => item?.name()), renamed)
  t.same((await find()).map(item => item?.name()), renamed, 'sync on a snapshot updates the pool')
  t.same([ tags.callCount, groups.callCount ], [ 4, 4 ], 'one read per explicit sync')

  // Resolve both refreshes in the same turn, with the pool's reply last.
  tags.onCall(4).resolves({ id: 'a', name: 'first reply', type })
  tags.onCall(5).resolves({ id: 'a', name: 'last reply', type })
  await Promise.all([ snapshots[0]!.sync(), tag.sync() ])
  t.equal((await bot.Tag.find({ id: 'a' }))?.name(), 'last reply')
})

test('a failed snapshot sync or a reply from a previous session cannot change the pool', async t => {
  const bot = await startBot(t.teardown.bind(t))
  bot.on('error', () => {})
  const refresh = gate()
  const read = sinon.stub(bot.puppet, 'tagPayload').callsFake(async id => {
    await setImmediate()
    return { id, name: 'old', type }
  })
  read.onSecondCall().callsFake(async id => {
    await refresh.blocked
    return { id, name: 'current', type }
  })
  sinon.stub(bot.puppet, 'tagPayloadDirty').resolves()
  const cold = bot.Tag.find({ id: 'a' })
  const tag = bot.Tag.pool.get('a')!
  const syncing = tag.sync()
  const snapshot = (await cold)!
  refresh.release()
  await syncing
  t.not(snapshot, tag)

  read.rejects(new Error('offline'))
  await t.rejects(snapshot.sync(), /offline/)
  t.equal(tag.name(), 'current')

  const delayed = gate()
  read.callsFake(async id => {
    await delayed.blocked
    return { id, name: 'late', type }
  })
  const retry = snapshot.sync()
  await setImmediate()
  bot.puppet.emit('logout', { contactId: 'bot', data: 'logout' })
  delayed.release()
  await retry
  t.equal(tag.name(), 'current')
})

test('a shared invalidated reply cannot populate a replacement pool entry', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const old = gate()
  const refresh = gate()
  const read = sinon.stub(bot.puppet, 'tagPayload').callsFake(async id => {
    await refresh.blocked
    return { id, name: 'current', type }
  })
  read.onFirstCall().callsFake(async id => {
    await old.blocked
    return { id, name: 'old', type }
  })
  sinon.stub(bot.puppet, 'tagPayloadDirty').resolves()
  const first = bot.Tag.find({ id: 'a' })
  bot.Tag.pool.delete('a')
  const second = bot.Tag.find({ id: 'a' })
  const replacement = bot.Tag.pool.get('a')!
  const syncing = replacement.sync()
  await setImmediate()
  t.equal(read.callCount, 2)
  old.release()
  t.same((await Promise.all([ first, second ])).map(item => item?.name()), [ 'old', 'old' ])
  t.equal(replacement.isReady(), false)
  refresh.release()
  await syncing
  t.equal(replacement.name(), 'current')
})
