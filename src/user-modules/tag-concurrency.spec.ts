#!/usr/bin/env -S node --no-warnings --loader ts-node/esm

import { setImmediate } from 'node:timers/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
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

test('contacts share tag and group lookups within one bot, preserving tag order', async t => {
  const bots = await Promise.all([ startBot(t.teardown.bind(t)), startBot(t.teardown.bind(t)) ])
  await Promise.all(bots.map(async (bot, index) => {
    const name = `bot-${index}`
    const tags = sinon.stub(bot.puppet, 'tagPayload').callsFake(async (id: string) => {
      if (id === 'slow') await setImmediate()
      return { id, name, type, groupId: 'group' }
    })
    const groups = sinon.stub(bot.puppet, 'tagGroupPayload').callsFake(async (id: string) => {
      await setImmediate()
      return { id, name, type }
    })
    const contacts = [ 'first', 'second' ].map(id => {
      const contact = new bot.Contact(id)
      contact.payload = { id, tags: [ 'slow', 'fast' ] } as PUPPET.payloads.Contact
      return contact
    })
    const lists = await Promise.all(contacts.map(contact => contact.tags()))
    t.equal(tags.callCount, 2, 'one lookup for each tag ID per bot')
    for (const list of lists) {
      t.same(list.map(tag => tag.id), [ 'slow', 'fast' ])
      t.same(list.map(tag => tag.name()), [ name, name ])
    }
    const resolved = await Promise.all(lists.flat().map(tag => tag.group()))
    t.equal(groups.callCount, 1, 'one lookup for the shared group per bot')
    t.same(resolved.map(group => group?.name()), [ name, name, name, name ])
  }))
})

test('tag and group reads share eight slots per bot', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const context = new AsyncLocalStorage<string>()
  const contexts: string[] = []
  let active = 0
  let peak = 0
  const read = (kind: string) => async (id: string) => {
    contexts.push(context.getStore()!)
    peak = Math.max(peak, ++active)
    await setImmediate()
    active--
    return { id, name: `${kind}-${id}`, type }
  }
  sinon.stub(bot.puppet, 'tagPayload').callsFake(read('tag'))
  sinon.stub(bot.puppet, 'tagGroupPayload').callsFake(read('group'))
  const ids = Array.from({ length: 8 }, (_, i) => String(i))
  const results = await Promise.all(ids.flatMap(id => context.run(id, () => [ bot.Tag.find({ id }), bot.TagGroup.find({ id }) ])))
  t.equal(peak, 8)
  t.same(contexts, ids.flatMap(id => [ id, id ]), 'queued reads keep the calling event context')
  t.same(results.map(item => item?.name()), ids.flatMap(id => [ `tag-${id}`, `group-${id}` ]))
})

test('contact.tags and Tag.findMulti schedule only one small batch at a time', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const ids = Array.from({ length: 19 }, (_, i) => String(i))
  let peak = 0
  let active = 0
  sinon.stub(bot.puppet, 'tagPayload').callsFake(async (id: string) => {
    peak = Math.max(peak, ++active)
    await setImmediate()
    active--
    return { id, name: id, type }
  })
  const contact = new bot.Contact('contact')
  contact.payload = { tags: ids } as PUPPET.payloads.Contact
  t.same((await contact.tags()).map(item => item.id), ids)
  t.equal(peak, 4)
  peak = 0
  const otherIds = ids.map(id => 'other-' + id)
  const tags = await bot.Tag.findMulti(otherIds.map(id => ({ id })))
  t.same(tags?.map(item => item.id), otherIds)
  t.equal(peak, 4)
})

test('sync waits for an older cold read, then invalidates and refreshes', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const calls: string[] = []
  const read = sinon.stub(bot.puppet, 'tagPayload').callsFake(async (id: string) => {
    const name = read.callCount === 1 ? 'old' : 'new'
    await setImmediate()
    calls.push(name)
    return { id, name, type }
  })
  sinon.stub(bot.puppet, 'tagPayloadDirty').callsFake(async () => { calls.push('invalidate') })
  const first = bot.Tag.find({ id: 'tag' })
  const pooled = bot.Tag.pool.get('tag')!
  await Promise.all([ first, pooled.sync() ])
  t.same(calls, [ 'old', 'invalidate', 'new' ])
  t.equal(pooled.name(), 'new')
})

test('evicting a pooled tag does not duplicate an in-flight fetch', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const read = sinon.stub(bot.puppet, 'tagPayload').resolves({ id: 'tag', name: 'shared', type })
  const before = bot.Tag.find({ id: 'tag' })
  bot.Tag.pool.delete('tag')
  const after = bot.Tag.find({ id: 'tag' })
  const [ first, second ] = await Promise.all([ before, after ])
  t.not(first, second)
  t.same([ first?.name(), second?.name() ], [ 'shared', 'shared' ])
  t.equal(read.callCount, 1)
})

test('a session change cannot turn an interrupted list into a valid empty list', async t => {
  const bot = await startBot(t.teardown.bind(t))
  bot.puppet.tagTagList = async () => []
  bot.puppet.tagGroupList = async () => []
  const results = Promise.allSettled([ bot.Tag.list(), bot.TagGroup.list() ])
  bot.puppet.emit('logout', { contactId: 'bot', data: 'logout' })
  t.same((await results).map(item => item.status), [ 'rejected', 'rejected' ])
})

test('logout drops queued reads and prevents late results from entering the new session', async t => {
  const bot = await startBot(t.teardown.bind(t))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const read = sinon.stub(bot.puppet, 'tagPayload').callsFake(async (id: string) => {
    await gate
    return { id, name: 'obsolete', type }
  })
  const lookups = Array.from({ length: 10 }, (_, i) => bot.Tag.find({ id: String(i) }))
  await setImmediate()
  const original = bot.Tag.pool.get('0')!
  bot.puppet.emit('logout', { contactId: 'bot', data: 'logout' })
  release()
  t.same(await Promise.all(lookups), Array(10).fill(undefined))
  t.equal(read.callCount, 8, 'two queued reads cancelled')
  t.notOk(original.payload)
  read.resolves({ id: '0', name: 'current', type })
  t.equal((await bot.Tag.find({ id: '0' }))?.name(), 'current')
})

test('a failed tag lookup emits one error for all waiters and allows a retry', async t => {
  const bot = await startBot(t.teardown.bind(t))
  const errors = sinon.spy()
  bot.on('error', errors)
  const read = sinon.stub(bot.puppet, 'tagPayload').rejects(new Error('unavailable'))
  const find = () => bot.Tag.find({ id: 'tag' })
  t.same(await Promise.all([ find(), find() ]), [ undefined, undefined ])
  t.equal(read.callCount, 1)
  t.equal(errors.callCount, 1)
  read.resolves({ id: 'tag', name: 'retried', type })
  t.equal((await find())?.name(), 'retried')
  t.equal(read.callCount, 2)
})
