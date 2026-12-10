#!/usr/bin/env -S node --no-warnings --loader ts-node/esm
/**
 *   Wechaty Chatbot SDK - https://github.com/wechaty/wechaty
 *
 *   @copyright 2016 Huan LI (李卓桓) <https://github.com/huan>, and
 *                   Wechaty Contributors <https://github.com/wechaty>.
 *
 *   Licensed under the Apache License, Version 2.0 (the "License");
 *   you may not use this file except in compliance with the License.
 *   You may obtain a copy of the License at
 *
 *       http://www.apache.org/licenses/LICENSE-2.0
 *
 *   Unless required by applicable law or agreed to in writing, software
 *   distributed under the License is distributed on an "AS IS" BASIS,
 *   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *   See the License for the specific language governing permissions and
 *   limitations under the License.
 *
 */
import {
  test,
  sinon,
}             from 'tstest'

import type * as PUPPET from '@juzi/wechaty-puppet'
import { PuppetMock }   from '@juzi/wechaty-puppet-mock'

import { WechatyBuilder } from '../wechaty-builder.js'
import type {
  RoomImpl,
  RoomProtectedProperty,
}                         from './room.js'

test('findAll()', async t => {
  const EXPECTED_ROOM_ID      = 'test-id'
  const EXPECTED_ROOM_TOPIC   = 'test-topic'
  const EXPECTED_ROOM_ID_LIST = [ EXPECTED_ROOM_ID ]

  const sandbox = sinon.createSandbox()

  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  await wechaty.start()

  sandbox.stub(puppet, 'roomSearch').resolves(EXPECTED_ROOM_ID_LIST)
  sandbox.stub(puppet, 'roomMemberList').resolves([])
  sandbox.stub(puppet, 'roomPayload').callsFake(async () => {
    await new Promise(resolve => setImmediate(resolve))
    return {
      topic: EXPECTED_ROOM_TOPIC,
    } as PUPPET.payloads.Room
  })
  const mockContact = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(mockContact)

  const future = new Promise(resolve => {
    wechaty.on('login', resolve)
  })
  await future

  const roomList = await wechaty.Room.findAll()
  t.equal(roomList.length, 1, 'should find 1 room')
  t.equal(await roomList[0]!.topic(), EXPECTED_ROOM_TOPIC, 'should get topic from payload')

  await wechaty.stop()
})

test('room.findAll() not login test', async t => {
  const EXPECTED_ROOM_ID      = 'test-id'
  const EXPECTED_ROOM_TOPIC   = 'test-topic'
  const EXPECTED_ROOM_ID_LIST = [ EXPECTED_ROOM_ID ]

  const sandbox = sinon.createSandbox()

  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  await wechaty.start()

  sandbox.stub(puppet, 'roomSearch').resolves(EXPECTED_ROOM_ID_LIST)
  sandbox.stub(puppet, 'roomMemberList').resolves([])
  sandbox.stub(puppet, 'roomPayload').callsFake(async () => {
    await new Promise(resolve => setImmediate(resolve))
    return {
      topic: EXPECTED_ROOM_TOPIC,
    } as PUPPET.payloads.Room
  })

  await t.rejects(wechaty.Room.findAll())

  await wechaty.stop()
})

test('room.say() smoke testing', async () => {

  const sandbox = sinon.createSandbox()
  const callback = sinon.spy()

  const puppet = new PuppetMock()
  const wechaty = WechatyBuilder.build({ puppet })

  const bot = puppet.mocker.createContact()
  puppet.mocker.login(bot)

  await wechaty.start()

  const EXPECTED_ROOM_ID         = 'roomId'
  const EXPECTED_ROOM_TOPIC      = 'test-topic'
  const EXPECTED_ROOM_ADDITIONAL_INFO = {
    subjectA: 'A',
    subjectB: 'B',
  }
  const EXPECTED_CONTACT_1_ID    = 'contact1'
  const EXPECTED_CONTACT_1_ALIAS = 'little1'
  const EXPECTED_CONTACT_2_ID    = 'contact2'
  const EXPECTED_CONTACT_2_ALIAS = 'big2'
  const CONTACT_MAP: { [contactId: string]: string } = {}
  CONTACT_MAP[EXPECTED_CONTACT_1_ID] = EXPECTED_CONTACT_1_ALIAS
  CONTACT_MAP[EXPECTED_CONTACT_2_ID] = EXPECTED_CONTACT_2_ALIAS

  sandbox.stub(puppet, 'roomMemberPayload').callsFake(async (_, contactId) => {
    await new Promise(resolve => setImmediate(resolve))
    return {
      id: contactId,
      roomAlias: CONTACT_MAP[contactId],
    } as PUPPET.payloads.RoomMember
  })
  sandbox.stub(puppet, 'roomPayload').callsFake(async () => {
    await new Promise(resolve => setImmediate(resolve))
    return {
      topic: EXPECTED_ROOM_TOPIC,
      additionalInfo: JSON.stringify(EXPECTED_ROOM_ADDITIONAL_INFO),
    } as PUPPET.payloads.Room
  })
  sandbox.stub(puppet, 'contactPayload').callsFake(async (contactId) => {
    await new Promise(resolve => setImmediate(resolve))
    return {
      id: contactId,
    } as PUPPET.payloads.Contact
  })
  // sandbox.spy(puppet, 'messageSendText')
  sandbox.stub(puppet, 'messageSendText').callsFake(callback)
  sandbox.stub(puppet, 'roomMemberList').resolves([])

  const fakeIdSearcher = async (...args: any[]) => {
    await new Promise(setImmediate)
    return [ args[0].id ]
  }
  sandbox.stub(puppet, 'contactSearch').callsFake(fakeIdSearcher)
  sandbox.stub(puppet, 'roomSearch').callsFake(fakeIdSearcher)

  const room = await wechaty.Room.find({ id: EXPECTED_ROOM_ID })
  const contact1 = await wechaty.Contact.find({ id: EXPECTED_CONTACT_1_ID })
  const contact2 = await wechaty.Contact.find({ id: EXPECTED_CONTACT_2_ID })

  if (!room || !contact1 || !contact2) {
    throw new Error('find by id: not found')
  }
  // await contact1.sync()
  // await contact2.sync()
  // await room.sync()

  test('room additional info', async t => {
    callback.resetHistory()
    const additionalInfo = room.additionalInfo()

    t.same(additionalInfo, EXPECTED_ROOM_ADDITIONAL_INFO, 'additional info should be matched')
  })

  test('say with Tagged Template', async t => {
    callback.resetHistory()
    await room.say`To be ${contact1} or not to be ${contact2}`

    t.same(callback.getCall(0).args, [
      // { contactId: EXPECTED_CONTACT_1_ID, roomId: EXPECTED_ROOM_ID },
      EXPECTED_ROOM_ID,
      'To be @little1 or not to be @big2',
      [ EXPECTED_CONTACT_1_ID, EXPECTED_CONTACT_2_ID ],
    ], 'Tagged Template say should be matched')
  })

  test('say with regular mention contact', async t => {
    callback.resetHistory()
    await room.say('Yo', contact1)

    t.same(callback.getCall(0).args, [
      // { contactId: EXPECTED_CONTACT_1_ID, roomId: EXPECTED_ROOM_ID },
      EXPECTED_ROOM_ID,
      '@little1 Yo',
      [ EXPECTED_CONTACT_1_ID ],
    ], 'Single mention should work with old ways')
  })

  test('say with multiple mention contact', async t => {
    callback.resetHistory()
    await room.say('hey buddies, let\'s party', contact1, contact2)

    t.same(callback.getCall(0).args, [
      // { contactId: EXPECTED_CONTACT_1_ID, roomId: EXPECTED_ROOM_ID },
      EXPECTED_ROOM_ID,
      '@little1 @big2 hey buddies, let\'s party',
      [ EXPECTED_CONTACT_1_ID, EXPECTED_CONTACT_2_ID ],
    ], 'Multiple mention should work with new way')
  })

  test('say with @all', async t => {
    callback.resetHistory()
    await room.say('hey buddies, let\'s party', '@all', contact1)

    t.same(callback.getCall(0).args, [
      // { contactId: EXPECTED_CONTACT_1_ID, roomId: EXPECTED_ROOM_ID },
      EXPECTED_ROOM_ID,
      '@all @little1 hey buddies, let\'s party',
      [ '@all', EXPECTED_CONTACT_1_ID ],
    ], 'should be alble to call with say')
  })

  test('say template string array with @all', async t => {
    callback.resetHistory()
    await room.say`hey ${'@all'} let's party, especially ${contact1}`

    t.same(callback.getCall(0).args, [
      // { contactId: EXPECTED_CONTACT_1_ID, roomId: EXPECTED_ROOM_ID },
      EXPECTED_ROOM_ID,
      'hey @all let\'s party, especially @little1',
      [ '@all', EXPECTED_CONTACT_1_ID ],
    ], 'should be alble to call with template string array')
  })

  await wechaty.stop()
})

test('Room.findAllIter() yields every room returned by roomSearch', async t => {
  const TOTAL = 6

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  const idList = Array.from({ length: TOTAL }, (_, idx) => `r-${idx}`)
  const buildPayload = (id: string) => ({ id, topic: `topic-${id}`, memberIdList: [], adminIdList: [] } as PUPPET.payloads.Room)

  sandbox.stub(puppet, 'roomSearch').resolves(idList)
  sandbox.stub(puppet, 'batchRoomPayload').callsFake(async (...args: any[]) => {
    const ids = args[0] as string[]
    return new Map(ids.map(id => [ id, buildPayload(id) ]))
  })

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const seen: string[] = []
  for await (const chunk of wechaty.Room.findAllIter()) {
    for (const room of chunk) {
      seen.push(room.id)
    }
  }

  t.equal(seen.length, TOTAL, `should yield ${TOTAL} rooms`)
  t.same(seen, idList, 'should yield rooms in search order')

  await wechaty.stop()
})

test('Room.findAllIter() chunks 101 rooms into [100, 1] at default batch=100', async t => {
  const TOTAL = 101

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  const idList = Array.from({ length: TOTAL }, (_, idx) => `r-${idx}`)
  sandbox.stub(puppet, 'roomSearch').resolves(idList)
  sandbox.stub(puppet, 'batchRoomPayload').callsFake(async (...args: any[]) => {
    const ids = args[0] as string[]
    return new Map(ids.map(id => [ id, { id, topic: id, memberIdList: [], adminIdList: [] } as PUPPET.payloads.Room ]))
  })

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const sizes: number[] = []
  for await (const chunk of wechaty.Room.findAllIter()) {
    sizes.push(chunk.length)
  }

  t.same(sizes, [ 100, 1 ], 'should split into two batches: 100 and 1')

  await wechaty.stop()
})

test('Room.findAllIter() honors early break without throwing', async t => {
  const TOTAL = 250

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  const idList = Array.from({ length: TOTAL }, (_, idx) => `r-${idx}`)
  sandbox.stub(puppet, 'roomSearch').resolves(idList)
  const batchSpy = sandbox.stub(puppet, 'batchRoomPayload').callsFake(async (...args: any[]) => {
    const ids = args[0] as string[]
    return new Map(ids.map(id => [ id, { id, topic: id, memberIdList: [], adminIdList: [] } as PUPPET.payloads.Room ]))
  })

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  let received = 0
  await t.resolves((async () => {
    for await (const chunk of wechaty.Room.findAllIter()) {
      received += chunk.length
      if (received >= 100) {
        break
      }
    }
  })(), 'breaking the loop should not throw')

  t.equal(received, 100, 'should stop after the first batch')
  t.equal(batchSpy.callCount, 1, 'should not invoke batchRoomPayload again after break')

  await wechaty.stop()
})

test('Room.findAllIter() invokes batchRoomPayload ceil(N/batch) times, not N times', async t => {
  const TOTAL = 100
  const BATCH = 25

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  const idList = Array.from({ length: TOTAL }, (_, idx) => `r-${idx}`)
  sandbox.stub(puppet, 'roomSearch').resolves(idList)

  const batchSpy = sandbox.stub(puppet, 'batchRoomPayload').callsFake(async (...args: any[]) => {
    const ids = args[0] as string[]
    return new Map(ids.map(id => [ id, { id, topic: id, memberIdList: [], adminIdList: [] } as PUPPET.payloads.Room ]))
  })
  const rawSpy = sandbox.spy(puppet, 'roomRawPayload')

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const rawCountBefore = rawSpy.callCount

  let received = 0
  for await (const chunk of wechaty.Room.findAllIter(undefined, { batch: BATCH })) {
    received += chunk.length
  }

  t.equal(received, TOTAL, 'should iterate all rooms')
  t.equal(batchSpy.callCount, Math.ceil(TOTAL / BATCH), `should invoke batchRoomPayload ${Math.ceil(TOTAL / BATCH)} times`)
  t.equal(rawSpy.callCount, rawCountBefore, 'should never fall back to per-id roomRawPayload during iteration')

  await wechaty.stop()
})

test('Room.findAllIter() with empty roomSearch yields nothing and does not throw', async t => {
  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  sandbox.stub(puppet, 'roomSearch').resolves([])
  const batchSpy = sandbox.stub(puppet, 'batchRoomPayload').resolves(new Map())

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  let chunkCount = 0
  await t.resolves((async () => {
    for await (const _chunk of wechaty.Room.findAllIter()) {
      chunkCount++
    }
  })(), 'empty iteration should not throw')

  t.equal(chunkCount, 0, 'should yield zero chunks')
  t.equal(batchSpy.callCount, 0, 'should not call batchRoomPayload when no ids')

  await wechaty.stop()
})

test('Room.findAllIter() throws when batch <= 0', async t => {
  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  sandbox.stub(puppet, 'roomSearch').resolves([])
  sandbox.stub(puppet, 'batchRoomPayload').resolves(new Map())

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  for (const badBatch of [ 0, -1 ]) {
    await t.rejects(
      (async () => {
        for await (const _chunk of wechaty.Room.findAllIter(undefined, { batch: badBatch })) {
          // should never reach here
        }
      })(),
      /batch must be positive/,
      `should throw when batch=${badBatch}`,
    )
  }

  await wechaty.stop()
})

test('Room.findAllIter() skips ids missing from payloadMap', async t => {
  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  sandbox.stub(puppet, 'roomSearch').resolves([ 'r1', 'r2', 'r3' ])
  sandbox.stub(puppet, 'batchRoomPayload').resolves(
    new Map([ [ 'r1', { id: 'r1', topic: 'topic-r1', memberIdList: [], adminIdList: [] } as PUPPET.payloads.Room ] ]),
  )

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const seen: string[] = []
  await t.resolves((async () => {
    for await (const chunk of wechaty.Room.findAllIter()) {
      for (const room of chunk) {
        seen.push(room.id)
      }
    }
  })(), 'missing ids should not throw or stall iteration')

  t.same(seen, [ 'r1' ], 'should yield only rooms whose payload was returned')

  await wechaty.stop()
})

test('Room.find({id}) dedupes concurrent ready() into one roomPayload and one roomMemberList', async t => {
  const EXPECTED_ROOM_ID = 'dedupe-room-id'
  const MEMBER_ID_LIST   = [ 'member-1', 'member-2', 'member-3' ]
  const TOTAL            = 100

  const sandbox = sinon.createSandbox()

  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  await wechaty.start()

  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const roomPayloadSpy = sandbox.stub(puppet, 'roomPayload').callsFake(async () => {
    await new Promise(resolve => setImmediate(resolve))
    return {
      id: EXPECTED_ROOM_ID,
      topic: 'dedupe-topic',
      memberIdList: MEMBER_ID_LIST,
    } as PUPPET.payloads.Room
  })
  const roomMemberListSpy = sandbox.stub(puppet, 'roomMemberList').resolves(MEMBER_ID_LIST)
  const contactPayloadSpy = sandbox.stub(puppet, 'contactPayload').callsFake(async (contactId: string) => {
    await new Promise(resolve => setImmediate(resolve))
    return {
      id: contactId,
      name: contactId,
    } as PUPPET.payloads.Contact
  })

  const roomList = await Promise.all(
    Array.from({ length: TOTAL }, () => wechaty.Room.find({ id: EXPECTED_ROOM_ID })),
  )

  t.equal(roomList.length, TOTAL, `should resolve all ${TOTAL} find() calls`)
  t.ok(roomList.every(room => room && room.id === EXPECTED_ROOM_ID), 'should return the same room for every call')
  t.equal(roomPayloadSpy.callCount, 1, 'should call roomPayload once')
  t.equal(roomMemberListSpy.callCount, 1, 'should call roomMemberList once')
  t.same(
    MEMBER_ID_LIST.map(memberId => contactPayloadSpy.withArgs(memberId).callCount),
    MEMBER_ID_LIST.map(() => 1),
    'should call contactPayload once per member',
  )

  await wechaty.stop()
})

test('Room.find({id}) retries roomPayload after a failed load', async t => {
  const EXPECTED_ROOM_ID    = 'retry-room-id'
  const EXPECTED_ROOM_TOPIC = 'retry-topic'

  const sandbox = sinon.createSandbox()

  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  wechaty.on('error', () => {})

  await wechaty.start()

  let targetCallCount = 0
  const roomPayloadStub = sandbox.stub(puppet, 'roomPayload').callsFake(async (roomId: string) => {
    targetCallCount++
    if (targetCallCount === 1) {
      throw new Error('roomPayload failed')
    }

    await new Promise(resolve => setImmediate(resolve))
    return {
      id: roomId,
      topic: EXPECTED_ROOM_TOPIC,
      memberIdList: [] as string[],
      adminIdList: [] as string[],
    } as PUPPET.payloads.Room
  })
  sandbox.stub(puppet, 'roomMemberList').resolves([])

  const first = await wechaty.Room.find({ id: EXPECTED_ROOM_ID })
  t.equal(first, undefined, 'should return undefined when the first load fails')

  const second = await wechaty.Room.find({ id: EXPECTED_ROOM_ID })
  if (!second) {
    throw new Error('should find the room after retry')
  }
  t.equal(await second.topic(), EXPECTED_ROOM_TOPIC, 'should load payload on retry')
  t.equal(
    roomPayloadStub.withArgs(EXPECTED_ROOM_ID).callCount,
    2,
    'should issue a fresh roomPayload on retry',
  )

  await wechaty.stop()
})

test('Room.ready(true) does not merge with normal loads', async t => {
  const EXPECTED_ROOM_ID = 'force-room-id'

  const defer = <T>(): { promise: Promise<T>, resolve: (value: T) => void } => {
    let resolveFn!: (value: T) => void
    const promise = new Promise<T>(resolve => {
      resolveFn = resolve
    })
    return { promise, resolve: resolveFn }
  }
  const normalPayload = defer<PUPPET.payloads.Room>()
  const forcedPayload = defer<PUPPET.payloads.Room>()

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })
  await wechaty.start()

  const roomPayloadStub = sandbox.stub(puppet, 'roomPayload')
  roomPayloadStub.onFirstCall().returns(normalPayload.promise)
  roomPayloadStub.onSecondCall().returns(forcedPayload.promise)
  sandbox.stub(puppet, 'roomMemberList').resolves([])

  const room = (wechaty.Room as any).load(EXPECTED_ROOM_ID) as RoomImpl
  const normalReady = room.ready()
  const forcedReady = room.ready(true)
  t.equal(roomPayloadStub.callCount, 2, 'forced ready should issue an independent roomPayload')

  normalPayload.resolve({
    id: EXPECTED_ROOM_ID,
    topic: 'normal-topic',
    memberIdList: [] as string[],
    adminIdList: [] as string[],
  } as PUPPET.payloads.Room)
  await normalReady

  forcedPayload.resolve({
    id: EXPECTED_ROOM_ID,
    topic: 'forced-topic',
    memberIdList: [] as string[],
    adminIdList: [] as string[],
  } as PUPPET.payloads.Room)
  await forcedReady

  t.equal(await room.topic(), 'forced-topic', 'should finish the forced load')
  await wechaty.stop()
})

test('Room.find returns a ready room without waiting for a failed forced refresh', async t => {
  const EXPECTED_ROOM_ID = 'cached-force-room-id'
  let rejectForced!: (reason: Error) => void
  const forcedPayload = new Promise<PUPPET.payloads.Room>((_resolve, reject) => {
    rejectForced = reject
  })

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })
  const errorSpy = sinon.spy()
  wechaty.on('error', errorSpy)
  t.teardown(() => wechaty.stop())
  await wechaty.start()

  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const roomPayloadStub = sandbox.stub(puppet, 'roomPayload')
  roomPayloadStub.onFirstCall().resolves({
    id: EXPECTED_ROOM_ID,
    topic: 'cached-topic',
    memberIdList: [] as string[],
    adminIdList: [] as string[],
  } as PUPPET.payloads.Room)
  roomPayloadStub.onSecondCall().returns(forcedPayload)
  sandbox.stub(puppet, 'roomMemberList').resolves([])

  const initialRoom = await wechaty.Room.find({ id: EXPECTED_ROOM_ID })
  if (!initialRoom) {
    throw new Error('should load the initial room')
  }

  const forcedReady = (initialRoom as RoomImpl).ready(true)
  const forcedResult = forcedReady.then(() => undefined, error => error as Error)
  t.equal(roomPayloadStub.callCount, 2, 'forced refresh should start immediately')

  const timeout = new Promise<never>((_resolve, reject) => {
    setImmediate(() => reject(new Error('cached Room.find should not wait for forced refresh')))
  })
  const cachedRoom = await Promise.race([
    wechaty.Room.find({ id: EXPECTED_ROOM_ID }),
    timeout,
  ])

  t.equal(cachedRoom, initialRoom, 'should return the cached room immediately')
  t.equal(errorSpy.callCount, 0, 'cached find should not emit an error')
  t.equal(roomPayloadStub.callCount, 2, 'cached find should not issue another request')

  rejectForced(new Error('forced refresh failed'))
  const forcedError = await forcedResult
  t.equal(forcedError?.message, 'forced refresh failed', 'should propagate the forced refresh failure')
})

test('Room.find({id}) returns ready room to concurrent waiter when roomMemberList fails after roomPayload resolves', async t => {
  const EXPECTED_ROOM_ID    = 'member-list-fail-room-id'
  const EXPECTED_ROOM_TOPIC = 'ready-topic'

  let rejectMemberList!: (reason: Error) => void
  const memberListPromise = new Promise<string[]>((_resolve, reject) => {
    rejectMemberList = reject
  })
  let notifyMemberListCalled!: () => void
  const memberListCalled = new Promise<void>(resolve => {
    notifyMemberListCalled = resolve
  })

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })
  const errorSpy = sinon.spy()
  wechaty.on('error', errorSpy)
  t.teardown(() => wechaty.stop())
  await wechaty.start()

  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const roomPayloadStub = sandbox.stub(puppet, 'roomPayload').resolves({
    id: EXPECTED_ROOM_ID,
    topic: EXPECTED_ROOM_TOPIC,
    memberIdList: [] as string[],
    adminIdList: [] as string[],
  } as PUPPET.payloads.Room)
  const roomMemberListStub = sandbox.stub(puppet, 'roomMemberList').callsFake(() => {
    notifyMemberListCalled()
    return memberListPromise
  })

  const firstFind = wechaty.Room.find({ id: EXPECTED_ROOM_ID })
  await memberListCalled

  const secondFind = wechaty.Room.find({ id: EXPECTED_ROOM_ID })
  t.equal(roomPayloadStub.callCount, 1, 'concurrent waiter should not trigger a second roomPayload')
  t.equal(roomMemberListStub.callCount, 1, 'concurrent waiter should not trigger a second roomMemberList')

  rejectMemberList(new Error('roomMemberList failed'))
  const [ firstRoom, secondRoom ] = await Promise.all([ firstFind, secondFind ])

  t.equal(firstRoom, undefined, 'initiator find should return undefined when roomMemberList fails')
  t.equal(errorSpy.callCount, 1, 'only initiator find should emit an error')
  t.ok(secondRoom, 'concurrent waiter find should still return the ready room')
  t.equal(secondRoom?.id, EXPECTED_ROOM_ID, 'concurrent waiter should receive the target room')
  t.equal(await secondRoom?.topic(), EXPECTED_ROOM_TOPIC, 'concurrent waiter should read the loaded payload')
  t.equal(roomPayloadStub.callCount, 1, 'should call roomPayload only once')
  t.equal(roomMemberListStub.callCount, 1, 'should call roomMemberList only once')

  const thirdRoom = await wechaty.Room.find({ id: EXPECTED_ROOM_ID })
  t.equal(thirdRoom, secondRoom, 'subsequent find should return the cached ready room')
  t.equal(roomPayloadStub.callCount, 1, 'subsequent find should not call roomPayload again')
  t.equal(roomMemberListStub.callCount, 1, 'subsequent find should not call roomMemberList again')
})

test('Room.find({id}) fails all concurrent waiters when roomPayload rejects and retries on next call', async t => {
  const EXPECTED_ROOM_ID    = 'payload-fail-concurrent-room-id'
  const EXPECTED_ROOM_TOPIC = 'recovered-topic'

  let rejectPayload!: (reason: Error) => void
  const firstPayloadPromise = new Promise<PUPPET.payloads.Room>((_resolve, reject) => {
    rejectPayload = reject
  })

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })
  const errorSpy = sinon.spy()
  wechaty.on('error', errorSpy)
  t.teardown(() => wechaty.stop())
  await wechaty.start()

  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const roomPayloadStub = sandbox.stub(puppet, 'roomPayload')
  roomPayloadStub.onFirstCall().returns(firstPayloadPromise)
  roomPayloadStub.onSecondCall().resolves({
    id: EXPECTED_ROOM_ID,
    topic: EXPECTED_ROOM_TOPIC,
    memberIdList: [] as string[],
    adminIdList: [] as string[],
  } as PUPPET.payloads.Room)
  sandbox.stub(puppet, 'roomMemberList').resolves([])

  const concurrentFinds = Promise.all([
    wechaty.Room.find({ id: EXPECTED_ROOM_ID }),
    wechaty.Room.find({ id: EXPECTED_ROOM_ID }),
    wechaty.Room.find({ id: EXPECTED_ROOM_ID }),
  ])
  t.equal(roomPayloadStub.callCount, 1, 'concurrent calls should share the first roomPayload request')

  rejectPayload(new Error('roomPayload failed'))
  const results = await concurrentFinds

  t.same(results, [ undefined, undefined, undefined ], 'initiator and all concurrent waiters should fail when roomPayload rejects')
  t.equal(errorSpy.callCount, 3, 'every failed find call should emit an error')

  const recoveredRoom = await wechaty.Room.find({ id: EXPECTED_ROOM_ID })
  t.ok(recoveredRoom, 'next find should retry and return the room')
  t.equal(await recoveredRoom?.topic(), EXPECTED_ROOM_TOPIC, 'retry should load the room payload')
  t.equal(roomPayloadStub.callCount, 2, 'retry should issue a second roomPayload request')
})

test('ProtectedProperties', async t => {
  type NotExistInWechaty = Exclude<RoomProtectedProperty, keyof RoomImpl>
  type NotExistTest = NotExistInWechaty extends never ? true : false

  const noOneLeft: NotExistTest = true
  t.ok(noOneLeft, 'should match Wechaty properties for every protected property')
})
