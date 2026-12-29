#!/usr/bin/env -S node --no-warnings --loader ts-node/esm

import { sinon, test } from 'tstest'
import * as PUPPET from '@juzi/wechaty-puppet'
import { PuppetMock } from '@juzi/wechaty-puppet-mock'

import { WechatyBuilder } from '../wechaty-builder.js'
import type { TagInterface } from '../user-modules/mod.js'

test('TagDelete delivers IDs without fetching or pooling deleted tags', async t => {
  const puppet = new PuppetMock() as unknown as PUPPET.impls.PuppetInterface
  const wechaty = WechatyBuilder.build({ puppet })
  t.teardown(async () => { await wechaty.stop() })
  await wechaty.start()

  const tagPayload = sinon.stub(puppet, 'tagPayload').callsFake(async (id: string) => ({
    id,
    name: 'original',
    type: PUPPET.types.Tag.Corporation,
  }))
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

  const created = await emitTag(PUPPET.types.TagEvent.TagCreate, [ '0' ])
  t.equal(created[0]?.name(), 'original', 'create still resolves tag details')
  const poolSize = wechaty.Tag.pool.size
  tagPayload.resetHistory()

  const deleted = await emitTag(PUPPET.types.TagEvent.TagDelete, idList)
  t.equal(tagPayload.callCount, 0)
  t.equal(wechaty.Tag.pool.size, poolSize, 'unknown deleted IDs do not enter the pool')
  t.same(deleted.map(tag => tag.id), idList)
  t.ok(deleted.every(tag => tag instanceof wechaty.Tag && !tag.payload), 'even cached IDs are ID-only')
})
