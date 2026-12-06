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
}           from 'tstest'

import type * as PUPPET from '@juzi/wechaty-puppet'
import { PuppetMock } from '@juzi/wechaty-puppet-mock'
import { WechatyBuilder } from '../wechaty-builder.js'

import {
  ContactImpl,
  ContactProtectedProperty,
}                             from './contact.js'

test('findAll()', async t => {
  const EXPECTED_NAME = 'TestingBot'
  const EXPECTED_ADDITIONAL_INFO = {
    subjectA: 'A',
    subjectB: 'B',
  }

  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  const mockContact = puppet.mocker.createContact({ name: EXPECTED_NAME, additionalInfo: JSON.stringify(EXPECTED_ADDITIONAL_INFO) })

  await wechaty.start()
  await puppet.mocker.login(mockContact)

  const contactList = await wechaty.Contact.findAll()
  t.equal(contactList.length, 1, 'should find 1 contact')
  t.equal(contactList[0]!.name(), EXPECTED_NAME, 'should get name from payload')
  t.same(contactList[0]!.payload, mockContact.payload, 'should get payload from mockContact')
  const additionalInfo = contactList[0]!.additionalInfo()
  t.same(additionalInfo, EXPECTED_ADDITIONAL_INFO, 'additional info should be matched')

  await wechaty.stop()
})

test('Should not be able to instanciate directly', async t => {
  t.throws(() => {
    const c = ContactImpl.load('xxx')
    t.fail(c.name())
  }, 'should throw when `Contact.load()`')

  t.throws(() => {
    const c = ContactImpl.load('xxx')
    t.fail(c.name())
  }, 'should throw when `Contact.load()`')
})

test('Should not be able to instanciate through cloneClass without puppet', async t => {
  t.throws(() => {
    const c = ContactImpl.load('xxx')
    t.fail(c.name())
  }, 'should throw when `MyContact.load()` without puppet')

  t.throws(() => {
    const c = ContactImpl.load('xxx')
    t.fail(c.name())
  }, 'should throw when `MyContact.load()` without puppet')

})

test('should throw when instanciate the global class', async t => {
  t.throws(() => {
    const c = ContactImpl.load('xxx')
    t.fail('should not run to here')
    t.fail(c.toString())
  }, 'should throw when we instanciate a global class')
})

test('findAllIter() yields every contact returned by contactSearch', async t => {
  const TOTAL = 7

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  const idList = Array.from({ length: TOTAL }, (_, idx) => `c-${idx}`)
  const buildPayload = (id: string) => ({ id, name: `name-${id}` } as PUPPET.payloads.Contact)

  sandbox.stub(puppet, 'contactSearch').resolves(idList)
  sandbox.stub(puppet, 'batchContactPayload').callsFake(async (...args: any[]) => {
    const ids = args[0] as string[]
    return new Map(ids.map(id => [ id, buildPayload(id) ]))
  })

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const seen: string[] = []
  for await (const chunk of wechaty.Contact.findAllIter()) {
    for (const contact of chunk) {
      seen.push(contact.id)
    }
  }

  t.equal(seen.length, TOTAL, `should yield ${TOTAL} contacts`)
  t.same(seen, idList, 'should yield contacts in search order')

  await wechaty.stop()
})

test('findAllIter() chunks 101 contacts into [100, 1] at default batch=100', async t => {
  const TOTAL = 101

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  const idList = Array.from({ length: TOTAL }, (_, idx) => `c-${idx}`)
  sandbox.stub(puppet, 'contactSearch').resolves(idList)
  sandbox.stub(puppet, 'batchContactPayload').callsFake(async (...args: any[]) => {
    const ids = args[0] as string[]
    return new Map(ids.map(id => [ id, { id, name: id } as PUPPET.payloads.Contact ]))
  })

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const sizes: number[] = []
  for await (const chunk of wechaty.Contact.findAllIter()) {
    sizes.push(chunk.length)
  }

  t.same(sizes, [ 100, 1 ], 'should split into two batches: 100 and 1')

  await wechaty.stop()
})

test('findAllIter() honors early break without throwing', async t => {
  const TOTAL = 250

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  const idList = Array.from({ length: TOTAL }, (_, idx) => `c-${idx}`)
  sandbox.stub(puppet, 'contactSearch').resolves(idList)
  const batchSpy = sandbox.stub(puppet, 'batchContactPayload').callsFake(async (...args: any[]) => {
    const ids = args[0] as string[]
    return new Map(ids.map(id => [ id, { id, name: id } as PUPPET.payloads.Contact ]))
  })

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  let received = 0
  await t.resolves((async () => {
    for await (const chunk of wechaty.Contact.findAllIter()) {
      received += chunk.length
      if (received >= 100) {
        break
      }
    }
  })(), 'breaking the loop should not throw')

  t.equal(received, 100, 'should stop after the first batch')
  t.equal(batchSpy.callCount, 1, 'should not invoke batchContactPayload again after break')

  await wechaty.stop()
})

test('findAllIter() invokes batchContactPayload ceil(N/batch) times, not N times', async t => {
  const TOTAL = 100
  const BATCH = 25

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  const idList = Array.from({ length: TOTAL }, (_, idx) => `c-${idx}`)
  sandbox.stub(puppet, 'contactSearch').resolves(idList)

  const batchSpy = sandbox.stub(puppet, 'batchContactPayload').callsFake(async (...args: any[]) => {
    const ids = args[0] as string[]
    return new Map(ids.map(id => [ id, { id, name: id } as PUPPET.payloads.Contact ]))
  })
  const rawSpy = sandbox.spy(puppet, 'contactRawPayload')

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  const loggedIn = new Promise<void>(resolve => wechaty.once('login', () => resolve()))
  await puppet.mocker.login(bot)
  await loggedIn

  const rawCountBefore = rawSpy.callCount

  let received = 0
  for await (const chunk of wechaty.Contact.findAllIter(undefined, { batch: BATCH })) {
    received += chunk.length
  }

  t.equal(received, TOTAL, 'should iterate all contacts')
  t.equal(batchSpy.callCount, Math.ceil(TOTAL / BATCH), `should invoke batchContactPayload ${Math.ceil(TOTAL / BATCH)} times`)
  t.equal(rawSpy.callCount, rawCountBefore, 'should never fall back to per-id contactRawPayload during iteration')

  await wechaty.stop()
})

test('findAllIter() with empty contactSearch yields nothing and does not throw', async t => {
  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  sandbox.stub(puppet, 'contactSearch').resolves([])
  const batchSpy = sandbox.stub(puppet, 'batchContactPayload').resolves(new Map())

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  let chunkCount = 0
  await t.resolves((async () => {
    for await (const _chunk of wechaty.Contact.findAllIter()) {
      chunkCount++
    }
  })(), 'empty iteration should not throw')

  t.equal(chunkCount, 0, 'should yield zero chunks')
  t.equal(batchSpy.callCount, 0, 'should not call batchContactPayload when no ids')

  await wechaty.stop()
})

test('findAllIter() throws when batch <= 0', async t => {
  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  sandbox.stub(puppet, 'contactSearch').resolves([])
  sandbox.stub(puppet, 'batchContactPayload').resolves(new Map())

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  for (const badBatch of [ 0, -1 ]) {
    await t.rejects(
      (async () => {
        for await (const _chunk of wechaty.Contact.findAllIter(undefined, { batch: badBatch })) {
          // should never reach here
        }
      })(),
      /batch must be positive/,
      `should throw when batch=${badBatch}`,
    )
  }

  await wechaty.stop()
})

test('findAllIter() skips ids missing from payloadMap', async t => {
  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  sandbox.stub(puppet, 'contactSearch').resolves([ 'c1', 'c2', 'c3' ])
  sandbox.stub(puppet, 'batchContactPayload').resolves(
    new Map([ [ 'c1', { id: 'c1', name: 'name-c1' } as PUPPET.payloads.Contact ] ]),
  )

  await wechaty.start()
  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const seen: string[] = []
  await t.resolves((async () => {
    for await (const chunk of wechaty.Contact.findAllIter()) {
      for (const contact of chunk) {
        seen.push(contact.id)
      }
    }
  })(), 'missing ids should not throw or stall iteration')

  t.same(seen, [ 'c1' ], 'should yield only contacts whose payload was returned')

  await wechaty.stop()
})

test('Contact.find({id}) dedupes concurrent ready() into one contactPayload', async t => {
  const EXPECTED_CONTACT_ID   = 'dedupe-contact-id'
  const EXPECTED_CONTACT_NAME = 'dedupe-contact'
  const TOTAL                 = 100

  const sandbox = sinon.createSandbox()

  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  await wechaty.start()

  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  const contactPayloadSpy = sandbox.stub(puppet, 'contactPayload').callsFake(async (contactId: string) => {
    await new Promise(resolve => setImmediate(resolve))
    return {
      id: contactId,
      name: EXPECTED_CONTACT_NAME,
    } as PUPPET.payloads.Contact
  })

  const contactList = await Promise.all(
    Array.from({ length: TOTAL }, () => wechaty.Contact.find({ id: EXPECTED_CONTACT_ID })),
  )

  t.equal(contactList.length, TOTAL, `should resolve all ${TOTAL} find() calls`)
  t.ok(contactList.every(contact => contact && contact.id === EXPECTED_CONTACT_ID), 'should return the same contact for every call')
  t.equal(contactList[0]!.name(), EXPECTED_CONTACT_NAME, 'should load payload')
  t.equal(contactPayloadSpy.withArgs(EXPECTED_CONTACT_ID).callCount, 1, 'should call contactPayload once')

  await wechaty.stop()
})

test('Contact.find({id}) retries contactPayload after a failed load', async t => {
  const EXPECTED_CONTACT_ID   = 'retry-contact-id'
  const EXPECTED_CONTACT_NAME = 'retry-contact'

  const sandbox = sinon.createSandbox()

  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })

  wechaty.on('error', () => {})

  await wechaty.start()

  const bot = puppet.mocker.createContact({ name: 'bot' })
  await puppet.mocker.login(bot)

  let targetCallCount = 0
  const contactPayloadStub = sandbox.stub(puppet, 'contactPayload').callsFake(async (contactId: string) => {
    if (contactId !== EXPECTED_CONTACT_ID) {
      return { id: contactId, name: contactId } as PUPPET.payloads.Contact
    }

    targetCallCount++
    if (targetCallCount === 1) {
      throw new Error('contactPayload failed')
    }

    await new Promise(resolve => setImmediate(resolve))
    return {
      id: contactId,
      name: EXPECTED_CONTACT_NAME,
    } as PUPPET.payloads.Contact
  })

  const first = await wechaty.Contact.find({ id: EXPECTED_CONTACT_ID })
  t.equal(first, undefined, 'should return undefined when the first load fails')

  const second = await wechaty.Contact.find({ id: EXPECTED_CONTACT_ID })
  if (!second) {
    throw new Error('should find the contact after retry')
  }
  t.equal(second.name(), EXPECTED_CONTACT_NAME, 'should load payload on retry')
  t.equal(
    contactPayloadStub.withArgs(EXPECTED_CONTACT_ID).callCount,
    2,
    'should issue a fresh contactPayload on retry',
  )

  await wechaty.stop()
})

test('Contact.ready(true) does not merge with normal loads', async t => {
  const EXPECTED_CONTACT_ID = 'force-contact-id'

  const defer = <T>(): { promise: Promise<T>, resolve: (value: T) => void } => {
    let resolveFn!: (value: T) => void
    const promise = new Promise<T>(resolve => {
      resolveFn = resolve
    })
    return { promise, resolve: resolveFn }
  }
  const normalPayload = defer<PUPPET.payloads.Contact>()
  const forcedPayload = defer<PUPPET.payloads.Contact>()

  const sandbox = sinon.createSandbox()
  const puppet = new PuppetMock() as any
  const wechaty = WechatyBuilder.build({ puppet })
  await wechaty.start()

  const contactPayloadStub = sandbox.stub(puppet, 'contactPayload')
  contactPayloadStub.onFirstCall().returns(normalPayload.promise)
  contactPayloadStub.onSecondCall().returns(forcedPayload.promise)

  const contact = (wechaty.Contact as any).load(EXPECTED_CONTACT_ID) as ContactImpl
  const normalReady = contact.ready()
  const forcedReady = contact.ready(true)
  t.equal(contactPayloadStub.callCount, 2, 'forced ready should issue an independent contactPayload')

  normalPayload.resolve({ id: EXPECTED_CONTACT_ID, name: 'normal-name' } as PUPPET.payloads.Contact)
  await normalReady
  forcedPayload.resolve({ id: EXPECTED_CONTACT_ID, name: 'forced-name' } as PUPPET.payloads.Contact)
  await forcedReady

  t.equal(contact.name(), 'forced-name', 'should finish the forced load')
  await wechaty.stop()
})

test('Contact.find returns a ready contact without waiting for a failed forced refresh', async t => {
  const EXPECTED_CONTACT_ID = 'cached-force-contact-id'
  let rejectForced!: (reason: Error) => void
  const forcedPayload = new Promise<PUPPET.payloads.Contact>((_resolve, reject) => {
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

  let targetCallCount = 0
  const contactPayloadStub = sandbox.stub(puppet, 'contactPayload').callsFake((contactId: string) => {
    if (contactId !== EXPECTED_CONTACT_ID) {
      return Promise.resolve({ id: contactId, name: contactId } as PUPPET.payloads.Contact)
    }

    targetCallCount++
    if (targetCallCount === 1) {
      return Promise.resolve({ id: EXPECTED_CONTACT_ID, name: 'cached-name' } as PUPPET.payloads.Contact)
    }
    return forcedPayload
  })

  const initialContact = await wechaty.Contact.find({ id: EXPECTED_CONTACT_ID })
  if (!initialContact) {
    throw new Error('should load the initial contact')
  }

  const forcedReady = (initialContact as ContactImpl).ready(true)
  const forcedResult = forcedReady.then(() => undefined, error => error as Error)
  t.equal(contactPayloadStub.withArgs(EXPECTED_CONTACT_ID).callCount, 2, 'forced refresh should start immediately')

  const timeout = new Promise<never>((_resolve, reject) => {
    setImmediate(() => reject(new Error('cached Contact.find should not wait for forced refresh')))
  })
  const cachedContact = await Promise.race([
    wechaty.Contact.find({ id: EXPECTED_CONTACT_ID }),
    timeout,
  ])

  t.equal(cachedContact, initialContact, 'should return the cached contact immediately')
  t.equal(errorSpy.callCount, 0, 'cached find should not emit an error')
  t.equal(contactPayloadStub.withArgs(EXPECTED_CONTACT_ID).callCount, 2, 'cached find should not issue another request')

  rejectForced(new Error('forced refresh failed'))
  const forcedError = await forcedResult
  t.equal(forcedError?.message, 'forced refresh failed', 'should propagate the forced refresh failure')
  t.equal(errorSpy.callCount, 1, 'only the forced refresh should emit an error')
})

test('ProtectedProperties', async t => {
  type NotExistInWechaty = Exclude<ContactProtectedProperty, keyof ContactImpl>
  type NotExistTest = NotExistInWechaty extends never ? true : false

  const noOneLeft: NotExistTest = true
  t.ok(noOneLeft, 'should match Wechaty properties for every protected property')
})
