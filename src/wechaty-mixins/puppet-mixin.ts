import * as PUPPET      from '@juzi/wechaty-puppet'
import { log, type LoggerLike } from '@juzi/wechaty-puppet'
import {
  GError,
  timeoutPromise,
  TimeoutPromiseGError,
}                       from 'gerror'

import {
  StateSwitch,
  BooleanIndicator,
  StateSwitchInterface,
}  from 'state-switch'

import { config, PUPPET_PAYLOAD_SYNC_GAP, PUPPET_PAYLOAD_SYNC_MAX_RETRY }               from '../config.js'
import { timestampToDate }      from '../pure-functions/timestamp-to-date.js'
import type {
  CallImpl,
  ContactImpl,
  ContactInterface,
  ContactSelfImpl,
  MessageImpl,
  RoomImpl,
  TagGroupInterface,
  TagInterface,
  WxxdOrderImpl,
  WxxdProductImpl,
}                               from '../user-modules/mod.js'

import type {
  WechatifyUserModuleMixin,
}                               from './wechatify-user-module-mixin.js'

import type { GErrorMixin } from './gerror-mixin.js'
import type { IoMixin }     from './io-mixin.js'
import { checkUntilChanged } from '../pure-functions/retry-policy.js'
import { ScanType } from '@juzi/wechaty-puppet/types'
import { resetTagReads } from '../user-modules/tag-lookup.js'

const PUPPET_MEMORY_NAME = 'puppet'

/**
 * Huan(202111): `puppetMixin` must extend `pluginMixin`
 *  because the `wechaty-redux` plugin need to be installed before
 *  the puppet started
 *
 * Huan(20211128): `puppetMixin` must extend `IoMixin`
 *  because the Io need the puppet instance to be ready when it starts
 */
const puppetMixin = <MixinBase extends WechatifyUserModuleMixin & GErrorMixin & IoMixin> (mixinBase: MixinBase) => {
  log.verbose('WechatyPuppetMixin', 'puppetMixin(%s)', mixinBase.name)

  abstract class PuppetMixin extends mixinBase {

    __puppet?: PUPPET.impls.PuppetInterface

    /** Registry of active Call instances keyed by callId. */
    __callPool: Map<string, CallImpl> = new Map()

    get puppet (): PUPPET.impls.PuppetInterface {
      if (!this.__puppet) {

        throw new Error('NOPUPPET')
      }
      return this.__puppet
    }

    readonly __readyState : StateSwitchInterface

    __loginIndicator: BooleanIndicator

    __puppetMixinInited = false

    __authGeneration = new AbortController()
    __authTail: Promise<void> = Promise.resolve()
    __tagTails = new Map<string, Promise<void>>()
    __authStopped = false
    __authSequence = 0
    __projectedAuthSequence = 0
    __readyRevision = 0
    __readyCleanup?: (error?: Error) => void
    __readyPending = new Map<(error?: Error) => void, number>()

    __clearReady (error?: Error, throughSequence = Infinity): void {
      if (throughSequence === Infinity) this.__readyRevision++
      for (const [ finish, sequence ] of this.__readyPending) {
        if (sequence <= throughSequence) finish(error)
      }
    }

    __resetAuth (stopped: boolean): void {
      this.__resetTagReads()
      this.__authGeneration.abort()
      this.__authGeneration = new AbortController()
      this.__authStopped = stopped
      this.__authTail = Promise.resolve()
      this.__tagTails.clear()
      this.__clearReady(new Error('Ready projection cancelled'))
      this.__loginIndicator.value(false)
      this.__readyState.inactive(true)
    }

    __resetTagReads (): void {
      resetTagReads(this)
      this.__wechatifiedTag?.pool.clear()
      this.__wechatifiedTagGroup?.pool.clear()
    }

    __assertAuthCurrent (signal: AbortSignal, stopped: boolean): void {
      if (signal.aborted || stopped) throw new Error('Authentication projection cancelled')
    }

    __enqueueTag (
      event: PUPPET.payloads.EventTag,
      dispatch: (payload: PUPPET.payloads.EventTag, signal: AbortSignal) => Promise<void>,
    ): Promise<void> {
      const signal = this.__authGeneration.signal
      // Dispatch and cleanup must use the same IDs even if the producer reuses its array.
      const ids = event.idList.slice()
      const payload = { ...event, idList: ids }
      // Each batch emits once. Wait only for earlier batches sharing a tag ID.
      const previous = new Set<Promise<void>>()
      for (const id of ids) {
        const pending = this.__tagTails.get(id)
        if (pending) previous.add(pending)
      }

      // Register the entire batch before dispatch starts, including on a cache hit.
      const delivery = Promise.all(previous).then(() =>
        signal.aborted || this.__authStopped ? undefined : dispatch(payload, signal),
      )
      const release = (): void => {
        for (const id of ids) {
          if (this.__tagTails.get(id) === tail) this.__tagTails.delete(id)
        }
      }
      // A failed lookup must not block a subsequent deletion. Preserve the
      // original rejection for the puppet's listener drain.
      const tail = delivery.then(release, release)
      for (const id of ids) this.__tagTails.set(id, tail)
      this.__observeProjection(delivery, signal)
      return delivery
    }

    __enqueueAuth (event: 'login' | 'logout', contactId: string, data?: string): Promise<void> {
      this.__resetTagReads()
      const signal = this.__authGeneration.signal
      const stopped = this.__authStopped
      const sequence = ++this.__authSequence
      if (stopped && event === 'logout') {
        const delivery = new Promise<void>(resolve => {
          this.__projectLogout(contactId, sequence, data)
          resolve()
        })
        this.__observeProjection(delivery, signal)
        return delivery
      }
      // Logout withdraws readiness for this authentication cycle; lifecycle
      // cancellation instead rejects every outstanding READY receipt.
      if (event === 'logout') this.__clearReady(undefined, sequence)
      const previous = this.__authTail
      const delivery = (async (): Promise<void> => {
        let cancel: () => void = () => {}
        const cancelled = new Promise<never>((_resolve, reject) => {
          cancel = (): void => { reject(new Error('Authentication projection cancelled')) }
          signal.addEventListener('abort', cancel, { once: true })
          if (signal.aborted || stopped) cancel()
        })
        try {
          await Promise.race([ previous, cancelled ])
          this.__assertAuthCurrent(signal, stopped)
          if (event === 'logout') {
            this.__projectLogout(contactId, sequence, data)
            return
          }
          // ready() writes into the shared ContactSelf pool after its await.
          // Fetch first so an obsolete generation cannot overwrite that object.
          const payload = await Promise.race([ this.puppet.contactPayload(contactId), cancelled ])
          this.__assertAuthCurrent(signal, stopped)
          const contact = (this.ContactSelf as typeof ContactSelfImpl).load(contactId)
          contact.payload = payload
          this.__projectedAuthSequence = sequence
          this.__loginIndicator.value(true)
          this.emit('login', contact)
          if (!signal.aborted && sequence === this.__authSequence && this.__readyPending.size === 0) {
            void this.__scheduleReady(undefined, true)
          }
        } finally {
          signal.removeEventListener('abort', cancel)
        }
      })()
      // Observe rejection for ordinary EventEmitters, but return the original
      // rejected promise so the service listener-drain retains delivery failure.
      this.__authTail = delivery.then(() => undefined, () => undefined)
      this.__observeProjection(delivery, signal)
      return delivery
    }

    __projectLogout (contactId: string, sequence: number, data?: string): void {
      const contact = (this.ContactSelf as typeof ContactSelfImpl).load(contactId)
      // Withdraw intervening READY, but not one owned by a later admitted login.
      this.__clearReady(undefined, sequence)
      this.__projectedAuthSequence = sequence
      this.__readyState.inactive(true)
      this.__loginIndicator.value(false)
      this.emit('logout', contact, data)
    }

    __observeProjection (delivery: Promise<void>, signal: AbortSignal): void {
      void delivery.catch((error: unknown): void => {
        if (signal.aborted || signal !== this.__authGeneration.signal) return
        try {
          this.emitError(error)
        } catch (reportError) {
          try {
            this.log.error('WechatyPuppetMixin', 'projection error observer failed: %s; original failure: %s', reportError, error)
          } catch {
            // Reporting must not create a second unhandled rejection. The
            // original delivery promise still carries the failure to drain.
          }
        }
      })
    }

    __scheduleReady (data?: string, fallback = false): Promise<void> {
      // A real READY replaces only the synthetic login fallback. Real events
      // retain independent receipts, payloads and timers in arrival order.
      if (!fallback) this.__readyCleanup?.()
      const signal = this.__authGeneration.signal
      const revision = this.__readyRevision
      const sequence = this.__authSequence
      const delivery = new Promise<void>((resolve, reject) => {
        let timeout: ReturnType<typeof setTimeout>
        const cleanup = (): void => {
          clearTimeout(timeout)
          this.off('login', onLogin)
        }
        const finish = (error?: unknown): void => {
          cleanup()
          this.__readyPending.delete(finish)
          if (this.__readyCleanup === finish) this.__readyCleanup = undefined
          if (error) reject(error)
          else resolve()
        }
        const onLogin = (): void => {
          if (this.__projectedAuthSequence < sequence) return
          cleanup()
          if (signal.aborted || revision !== this.__readyRevision) {
            finish(new Error('Ready projection cancelled'))
            return
          }
          timeout = setTimeout(() => {
            if (signal.aborted || revision !== this.__readyRevision) {
              finish(new Error('Ready projection cancelled'))
              return
            }
            try {
              if (this.__loginIndicator.value() && (!fallback || this.puppet.readyIndicator.value())) {
                this.__readyState.active(true)
                this.emit('ready', data)
              }
              finish()
            } catch (error) {
              finish(error)
            }
          }, 15 * 1000)
        }
        this.__readyPending.set(finish, sequence)
        if (fallback) this.__readyCleanup = finish
        if (this.__authStopped) {
          finish(new Error('Ready projection cancelled'))
        } else if (this.__loginIndicator.value() && this.__projectedAuthSequence >= sequence) {
          onLogin()
        } else {
          this.on('login', onLogin)
          timeout = setTimeout(() => finish(new Error('waiting for login timeout')), 60 * 1000)
        }
      })
      this.__observeProjection(delivery, signal)
      return delivery
    }

    constructor (...args: any[]) {
      log.verbose('WechatyPuppetMixin', 'construct()')
      super(...args)

      this.__readyState = new StateSwitch('WechatyReady', { log })
      this.__loginIndicator = new BooleanIndicator()

      this.on('login', () => {
        this.__loginIndicator.value(true)
      })
      this.on('logout', () => {
        this.__loginIndicator.value(false)
      })
    }

    override async start (): Promise<void> {
      this.log.verbose('WechatyPuppetMixin', 'start()')
      this.__resetAuth(false)

      this.log.verbose('WechatyPuppetMixin', 'start() super.start() ...')
      await super.start()
      this.log.verbose('WechatyPuppetMixin', 'start() super.start() ... done')

      try {
        /**
         * reset the `wechaty.ready()` state
         *  if it was previous set to `active`
         */
        if (this.__readyState.active()) {
          this.__readyState.inactive(true)
        }

        try {
          this.log.verbose('WechatyPuppetMixin', 'start() starting puppet ...')
          await timeoutPromise(
            this.puppet.start(),
            15 * 1000,  // 15 seconds timeout
          )
          this.log.verbose('WechatyPuppetMixin', 'start() starting puppet ... done')
        } catch (e) {
          if (e instanceof TimeoutPromiseGError) {
            /**
             * Huan(202111):
             *
             *  We should throw the Timeout error when the puppet.start() can not be finished in time.
             *  However, we need to compatible with some buggy puppet implementations which will not resolve the promise.
             *
             * TODO: throw the Timeout error when the puppet.start() can not be finished in time.
             *
             * e.g. after resolve @issue https://github.com/padlocal/wechaty-puppet-padlocal/issues/116
             */
            this.log.warn('WechatyPuppetMixin', 'start() starting puppet ... timeout')
            this.log.warn('WechatyPuppetMixin', 'start() puppet info: %s', this.puppet)
          } else {
            throw e
          }
        }

      } catch (e) {
        this.emitError(e)
      }
    }

    override async stop (): Promise<void> {
      this.log.verbose('WechatyPuppetMixin', 'stop()')
      this.__resetAuth(true)

      try {
        this.log.verbose('WechatyPuppetMixin', 'stop() stopping puppet ...')
        await timeoutPromise(
          this.puppet.stop(),
          15 * 1000,  // 15 seconds timeout
        )
        this.log.verbose('WechatyPuppetMixin', 'stop() stopping puppet ... done')
      } catch (e) {
        if (e instanceof TimeoutPromiseGError) {
          this.log.warn('WechatyPuppetMixin', 'stop() stopping puppet ... timeout')
          this.log.warn('WechatyPuppetMixin', 'stop() puppet info: %s', this.puppet)
        }
        this.emitError(e)
      }

      this.log.verbose('WechatyPuppetMixin', 'stop() super.stop() ...')
      await super.stop()
      this.log.verbose('WechatyPuppetMixin', 'stop() super.stop() ... done')

      this.__callPool.clear()
    }

    async ready (): Promise<void> {
      this.log.verbose('WechatyPuppetMixin', 'ready()')
      await this.__readyState.stable('active')
      this.log.silly('WechatyPuppetMixin', 'ready() this.readyState.stable(on) resolved')
    }

    override async init (): Promise<void> {
      this.log.verbose('WechatyPuppetMixin', 'init()')
      await super.init()

      if (this.__puppetMixinInited) {
        this.log.verbose('WechatyPuppetMixin', 'init() skipped because this puppet has already been inited before.')
        return
      }
      this.__puppetMixinInited = true

      this.log.verbose('WechatyPuppetMixin', 'init() instanciating puppet instance ...')
      /**
       * Forward `WechatyOptions.logger` down into `PuppetOptions.logger` so
       * that the puppet layer emits logs through the same logger the caller
       * supplied to Wechaty.
       */
      const basePuppetOptions = 'puppetOptions' in this.__options
        ? this.__options.puppetOptions
        : undefined
      const mergedPuppetOptions = this.__options.logger
        ? { ...(basePuppetOptions ?? {}), logger: this.__options.logger }
        : basePuppetOptions
      const puppetInstance = await PUPPET.helpers.resolvePuppet({
        puppet: this.__options.puppet || config.systemPuppetName(),
        puppetOptions: mergedPuppetOptions,
      })

      /**
       * Adopt the puppet's effective logger onto the Wechaty side, so that
       * `wechaty.log` and, via the accessory chain, every user module
       * (`Contact.log`, `Message.log`, ...) route through it. `PuppetInterface`
       * hides `log` (via `PuppetSkeletonProtectedProperty`), so a structural
       * cast is required. The `??` guards third-party puppets that never
       * adopted the pluggable logger — those fall back to the brolog `log`
       * already assigned in WechatySkeleton.
       *
       * Adopted immediately after `resolvePuppet` so the rest of init() —
       * setMemory / setupPuppetEvents / the sync `emit('puppet')` listeners —
       * all route through the caller-supplied logger, not brolog.
       */
      const puppetLog = (puppetInstance as unknown as { log?: LoggerLike }).log
      if (puppetLog) {
        this.__log = puppetLog
      }

      this.log.verbose('WechatyPuppetMixin', 'init() instanciating puppet instance ... done')

      /**
       * Plug the Memory Card to Puppet
       */
      this.log.verbose('WechatyPuppetMixin', 'init() setting memory ...')
      const puppetMemory = this.memory.multiplex(PUPPET_MEMORY_NAME)
      puppetInstance.setMemory(puppetMemory)
      this.log.verbose('WechatyPuppetMixin', 'init() setting memory ... done')

      /**
       * Propagate Puppet Events to Wechaty
       */
      this.log.verbose('WechatyPuppetMixin', 'init() setting up events ...')
      this.__setupPuppetEvents(puppetInstance)
      this.log.verbose('WechatyPuppetMixin', 'init() setting up events ... done')

      /**
        * Private Event
        *   - Huan(202005): emit puppet when set
        *   - Huan(202110): @see https://github.com/wechaty/redux/blob/16af0ae01f72e37f0ee286b49fa5ccf69850323d/src/wechaty-redux.ts#L82-L98
        */
      this.log.verbose('WechatyPuppetMixin', 'init() emitting "puppet" event ...')
      ;(this.emit as any)('puppet', puppetInstance)
      this.log.verbose('WechatyPuppetMixin', 'init() emitting "puppet" event ... done')

      this.__puppet = puppetInstance
    }

    __setupPuppetEvents (puppet: PUPPET.impls.PuppetInterface): void {
      this.log.verbose('WechatyPuppetMixin', '__setupPuppetEvents(%s)', puppet)

      const eventNameList: PUPPET.types.PuppetEventName[] = Object.keys(PUPPET.types.PUPPET_EVENT_DICT) as PUPPET.types.PuppetEventName[]
      for (const eventName of eventNameList) {
        this.log.verbose('PuppetMixin',
          '__setupPuppetEvents() puppet.on(%s) (listenerCount:%s) registering...',
          eventName,
          puppet.listenerCount(eventName),
        )

        switch (eventName) {
          case 'dong':
            puppet.on('dong', payload => {
              this.emit('dong', payload.data)
            })
            break

          case 'error':
            puppet.on('error', payload => {
              /**
               * Huan(202112):
               *  1. remove `payload.data` after it has been sunset (after Dec 31, 2022)
               *  2. throw error if `payload.gerror` is not exists (for enforce puppet strict follow the error event schema)
               */
              this.emit('error', GError.from(payload.gerror || payload.data || payload))
            })
            break

          case 'heartbeat':
            puppet.on('heartbeat', payload => {
              /**
               * Use `watchdog` event from Puppet to `heartbeat` Wechaty.
               */
              // TODO: use a throttle queue to prevent beat too fast.
              this.emit('heartbeat', payload.data)
            })
            break

          case 'friendship':
            puppet.on('friendship', async payload => {
              const friendship = this.Friendship.load(payload.friendshipId)
              try {
                await friendship.ready()
                await friendship.contact().sync()
                this.emit('friendship', friendship)
                friendship.contact().emit('friendship', friendship)
              } catch (e) {
                this.emit('error', GError.from(e))
              }
            })
            break

          case 'login':
            puppet.on('login', payload => this.__enqueueAuth('login', payload.contactId))
            break

          case 'logout':
            puppet.on('logout', payload => this.__enqueueAuth('logout', payload.contactId, payload.data))
            break

          case 'message':
            puppet.on('message', async payload => {
              try {
                const msg = await this.Message.find({ id: payload.messageId })
                if (!msg) {
                  this.emit('error', GError.from('message not found for id: ' + payload.messageId))
                  return
                }

                this.emit('message', msg)

                const room     = msg.room()
                const listener = msg.listener()

                if (room) {
                  room.emit('message', msg)
                } else if (listener) {
                  listener.emit('message', msg)
                } else {
                  this.emit('error', GError.from('message without room and listener'))
                }
              } catch (e) {
                this.emit('error', GError.from(e))
              }
            })
            break

          case 'post':
            puppet.on('post', async payload => {
              try {
                const post = await this.Post.find({ id: payload.postId })
                if (!post) {
                  this.emit('error', GError.from('post not found for id: ' + payload.postId))
                  return
                }

                this.emit('post', post)
              } catch (e) {
                this.emit('error', GError.from(e))
              }
            })
            break

          case 'post-comment':
            puppet.on('post-comment', async payload => {
              try {
                const comment = await this.Post.find({ id: payload.commentId })
                const post = await this.Post.find({ id: payload.postId })
                if (!post) {
                  this.emit('error', GError.from('post not found for id: ' + payload.postId))
                  return
                }
                if (!comment) {
                  this.emit('error', GError.from('comment not found for id: ' + payload.commentId))
                  return
                }
                this.emit('post-comment', comment, post)
              } catch (e) {
                this.emit('error', GError.from(e))
              }
            })
            break

          case 'post-tap':
            puppet.on('post-tap', async payload => {
              try {
                const post = await this.Post.find({ id: payload.postId })
                const contact = await this.Contact.find({ id: payload.contactId })
                const date = timestampToDate(payload.timestamp)
                if (!post) {
                  this.emit('error', GError.from('post not found for id: ' + payload.postId))
                  return
                }
                if (!contact) {
                  this.emit('error', GError.from('contact not found for id: ' + payload.contactId))
                  return
                }
                this.emit('post-tap', post, contact, payload.tapType, payload.tap, date)
              }  catch (e) {
                this.emit('error', GError.from(e))
              }
            })
            break

          case 'room-member-load':
            puppet.on('room-member-load', payload => {
              this.emit('room-member-load', payload)
            })
            break

          case 'room-member-lazy-load-finished':
            puppet.on('room-member-lazy-load-finished', () => {
              this.emit('room-member-lazy-load-finished')
            })
            break

          case 'ready':
            puppet.on('ready', (payload?: PUPPET.payloads.EventReady) => this.__scheduleReady(payload?.data))
            break

          case 'room-invite':
            puppet.on('room-invite', async payload => {
              const roomInvitation = this.RoomInvitation.load(payload.roomInvitationId)
              this.emit('room-invite', roomInvitation)
            })
            break

          case 'room-join':
            puppet.on('room-join', async payload => {
              try {
                const room = await this.Room.find({ id: payload.roomId })
                if (!room) {
                  throw new Error('no room found for id: ' + payload.roomId)
                }
                await room.sync()

                const inviteeListAll = await Promise.all(
                  payload.inviteeIdList.map(id => this.Contact.find({ id })),
                )
                const inviteeList = inviteeListAll.filter(c => !!c) as ContactInterface[]

                const inviter = await this.Contact.find({ id: payload.inviterId })
                if (!inviter) {
                  throw new Error('no inviter found for id: ' + payload.inviterId)
                }

                const date = timestampToDate(payload.timestamp)

                this.emit('room-join', room, inviteeList, inviter, date)
                room.emit('join', inviteeList, inviter, date)
              } catch (e) {
                this.emit('error', GError.from(e))
              }
            })
            break

          case 'room-leave':
            puppet.on('room-leave', async payload => {
              try {
                const room = await this.Room.find({ id: payload.roomId })
                if (!room) {
                  throw new Error('no room found for id: ' + payload.roomId)
                }

                /**
                 * See: https://github.com/wechaty/wechaty/pull/1833
                 */
                await room.sync()

                const leaverListAll = await Promise.all(
                  payload.removeeIdList.map(id => this.Contact.find({ id })),
                )
                const leaverList = leaverListAll.filter(c => !!c) as ContactInterface[]

                const remover = await this.Contact.find({ id: payload.removerId })
                if (!remover) {
                  throw new Error('no remover found for id: ' + payload.removerId)
                }
                const date = timestampToDate(payload.timestamp)

                this.emit('room-leave', room, leaverList, remover, date)
                room.emit('leave', leaverList, remover, date)

                // issue #254
                if (payload.removeeIdList.includes(puppet.currentUserId)) {
                  await puppet.roomPayloadDirty(payload.roomId)
                  await puppet.roomMemberPayloadDirty(payload.roomId)
                }
              } catch (e) {
                this.emit('error', GError.from(e))
              }
            })
            break

          case 'room-topic':
            puppet.on('room-topic', async payload => {
              try {
                const room = await this.Room.find({ id: payload.roomId })
                if (!room) {
                  throw new Error('no room found for id: ' + payload.roomId)
                }
                await room.sync()

                const changer = await this.Contact.find({ id: payload.changerId })
                if (!changer) {
                  throw new Error('no changer found for id: ' + payload.changerId)
                }
                const date = timestampToDate(payload.timestamp)

                this.emit('room-topic', room, payload.newTopic, payload.oldTopic, changer, date)
                room.emit('topic', payload.newTopic, payload.oldTopic, changer, date)
              } catch (e) {
                this.emit('error', GError.from(e))
              }
            })
            break

          case 'room-announce':
            puppet.on('room-announce', async payload => {
              try {
                const room = await this.Room.find({ id: payload.roomId })
                if (!room) {
                  throw new Error('no room found for id: ' + payload.roomId)
                }

                await room.sync()
                let changer: ContactInterface | undefined
                try {
                  if (payload.changerId) {
                    changer = await this.Contact.find({ id: payload.changerId })
                  }
                } catch (e) {
                  this.log.warn('room-announce', 'room-announce event error: %s', (e as Error).message)
                }
                const date = timestampToDate(payload.timestamp)
                this.emit('room-announce', room, payload.newAnnounce, changer, payload.oldAnnounce, date)
                room.emit('announce', payload.newAnnounce, changer, payload.oldAnnounce, date)
              }  catch (e) {
                this.emit('error', GError.from(e))
              }
            })
            break

          case 'scan':
            puppet.on('scan', async payload => {
              this.__readyState.inactive(true)
              const date = timestampToDate(payload.createTimestamp || payload.timestamp || 0)
              const expireDate = payload.expireTimestamp ? timestampToDate(payload.expireTimestamp) : undefined
              this.emit('scan', payload.qrcode || '', payload.status, payload.data || '', payload.type || ScanType.Unknown, date, expireDate)
            })
            break

          case 'tag':
            puppet.on('tag', event => this.__enqueueTag(event, async (payload, signal) => {
              const date = timestampToDate(payload.timestamp)
              switch (payload.type) {
                case PUPPET.types.TagEvent.TagCreate: {
                  const newTagPromises = payload.idList.map(id => this.Tag.find({ id }))
                  const newTags = await Promise.all(newTagPromises)
                  if (signal.aborted) return
                  this.emit('tag', payload.type, newTags, date)
                  break
                }
                case PUPPET.types.TagEvent.TagDelete: {
                  // Deleted tags may no longer be readable. Keep the Tag[] contract
                  // without fetching details or retaining deleted IDs in the pool.
                  const deletedTags = payload.idList.map(id => new this.Tag(id))
                  this.emit('tag', payload.type, deletedTags, date)
                  break
                }
                case PUPPET.types.TagEvent.TagRename: {
                  // On a cache miss find() may already read the new name. Only
                  // retry against a name that was cached before this lookup.
                  const oldNames = new Map(payload.idList.map(id => [ id, this.Tag.pool.get(id)?.name() ]))
                  const renamedTagPromises = payload.idList.map(id => this.Tag.find({ id }))
                  const renamedTags = (await Promise.all(renamedTagPromises)).filter(tag => !!tag) as TagInterface[]
                  await Promise.all(renamedTags.map(async tag => {
                    const oldName = oldNames.get(tag.id)
                    const result = await checkUntilChanged(PUPPET_PAYLOAD_SYNC_GAP, PUPPET_PAYLOAD_SYNC_MAX_RETRY, async () => {
                      if (signal.aborted) return true
                      await tag.sync()
                      return !oldName || tag.name() !== oldName
                    })
                    if (!result) {
                      this.log.warn('WechatyPuppetMixin', 'tagRenameEvent still get old name after %s retries for tag %s', PUPPET_PAYLOAD_SYNC_MAX_RETRY, tag.id)
                    }
                  }))
                  if (signal.aborted) return
                  this.emit('tag', payload.type, renamedTags, date)
                  // TODO: bind tag-rename to tag instance
                  break
                }
                default:
                  throw new Error('tagEventType ' + payload.type + ' unsupported!')
              }
            }))
            break

          case 'tag-group':
            puppet.on('tag-group', async payload => {
              const date = timestampToDate(payload.timestamp)
              switch (payload.type) {
                case PUPPET.types.TagGroupEvent.TagGroupCreate: {
                  const newTagGroupPromises = payload.idList.map(id =>
                    this.TagGroup.find({ id }),
                  )
                  const newTagGroups = await Promise.all(newTagGroupPromises)
                  this.emit('tag-group', payload.type, newTagGroups, date)
                  break
                }
                case PUPPET.types.TagGroupEvent.TagGroupDelete: {
                  const deletedTagGroupPromises = payload.idList.map(id =>
                    this.TagGroup.find({ id }),
                  )
                  const deletedTagGroups = await Promise.all(deletedTagGroupPromises)
                  this.emit('tag-group', payload.type, deletedTagGroups, date)
                  break
                  // TODO: bind tagGroup-delete to tagGroup instance
                }
                case PUPPET.types.TagGroupEvent.TagGroupRename: {
                  const renamedTagGroupPromises = payload.idList.map(id =>
                    this.TagGroup.find({ id }),
                  )
                  const renamedTagGroups = (await Promise.all(renamedTagGroupPromises)) as TagGroupInterface[]
                  await Promise.all(renamedTagGroups.map(async tagGroup => {
                    const oldName = tagGroup.name()
                    const result = await checkUntilChanged(PUPPET_PAYLOAD_SYNC_GAP, PUPPET_PAYLOAD_SYNC_MAX_RETRY, async () => {
                      await tagGroup.sync()
                      return tagGroup.name() === oldName
                    })
                    if (!result) {
                      this.log.warn('WechatyPuppetMixin', 'tagGroupRenameEvent still get old name after %s retries for tagGroup %s', PUPPET_PAYLOAD_SYNC_MAX_RETRY, tagGroup.id)
                    }
                  }))
                  this.emit('tag-group', payload.type, renamedTagGroups, date)
                  // TODO: bind tagGroup-rename to tagGroup instance
                  break
                }
                default:
                  throw new Error('tagGroupEventType ' + payload.type + ' unsupported!')
              }

            })
            break

          case 'verify-code':
            puppet.on('verify-code', (payload) => {
              this.emit('verify-code', payload.id, payload.message || '', payload.scene || PUPPET.types.VerifyCodeScene.UNKNOWN, payload.status || PUPPET.types.VerifyCodeStatus.UNKNOWN)
            })
            break

          case 'verify-slide':
            puppet.on('verify-slide', (payload) => {
              this.emit('verify-slide', payload.scene || PUPPET.types.VerifySlideScene.UNKNOWN, payload.status || PUPPET.types.VerifySlideStatus.UNKNOWN, payload.sliderExeUrl || '', payload.sliderVerifyEncrypt || '')
            })
            break

          case 'same-net-verify':
            puppet.on('same-net-verify', (payload) => {
              this.emit('same-net-verify', payload.id || '', payload.scene || PUPPET.types.SameNetVerifyScene.UNKNOWN, payload.status || PUPPET.types.SameNetVerifyStatus.UNKNOWN, payload.apkQrcodeUrl || '', payload.apkUrl || '', payload.verifyQrcodeUrl || '', payload.expireTimestamp || 0)
            })
            break

          case 'org-broadcast-created':
            puppet.on('org-broadcast-created', (payload) => {
              this.emit('org-broadcast-created', payload.orgBroadcastId || '', payload.messageId || '')
            })
            break

          case 'org-broadcast-sent':
            puppet.on('org-broadcast-sent', (payload) => {
              this.emit('org-broadcast-sent', payload.orgBroadcastId || '')
            })
            break

          case 'contact-enter-conversation':
            puppet.on('contact-enter-conversation', async (payload) => {
              const contact = await this.Contact.find({ id: payload.contactId })
              if (contact) {
                const date = payload.timestamp ? timestampToDate(payload.timestamp) : undefined
                this.emit('contact-enter-conversation', contact, date, payload.scene)
                contact.emit('enter-conversation', date, payload.scene)
              } else {
                this.log.verbose('PuppetMixin',
                  '__setupPuppetEvents() contact-enter-conversation event contact not found for id: %s',
                  payload.contactId,
                )
              }
            })
            break

          case 'contact-lead-filled':
            puppet.on('contact-lead-filled', async (payload) => {
              const contact = await this.Contact.find({ id: payload.contactId })
              if (contact) {
                const leads = payload.leads
                const date = payload.timestamp ? timestampToDate(payload.timestamp) : undefined
                this.emit('contact-lead-filled', contact, leads, date)
                contact.emit('lead-filled', leads, date)
              } else {
                this.log.verbose('PuppetMixin',
                  '__setupPuppetEvents() contact-lead-filled event contact not found for id: %s',
                  payload.contactId,
                )
              }
            })
            break

          case 'reset':
            // Do not propagation `reset` event from puppet
            break

          case 'dirty':
            /**
             * https://github.com/wechaty/wechaty-puppet-service/issues/43
             */
            puppet.on('dirty', async ({ payloadType, payloadId }) => {
              try {
                switch (payloadType) {
                  case PUPPET.types.Payload.Contact: {
                    const contact = await this.Contact.find({ id: payloadId }) as unknown as undefined | ContactImpl
                    await contact?.ready(true)
                    break
                  }
                  case PUPPET.types.Payload.Room: {
                    const room = await this.Room.find({ id: payloadId })  as unknown as undefined | RoomImpl
                    await room?.ready(true)
                    break
                  }
                  case PUPPET.types.Payload.RoomMember: {
                    if (payloadId.includes(PUPPET.STRING_SPLITTER)) {
                      break
                    }
                    const room = await this.Room.find({ id: payloadId }) as unknown as undefined | RoomImpl
                    await room?.ready()
                    break
                  }

                  /**
                   * Huan(202008): noop for the following
                   */
                  case PUPPET.types.Payload.Friendship:
                    // Friendship has no payload
                    break
                  case PUPPET.types.Payload.Message: {
                    // Message does not need to dirty (?)
                    const message = await this.Message.find({ id: payloadId }) as unknown as undefined | MessageImpl
                    await message?.ready(true)
                    break
                  }
                  case PUPPET.types.Payload.Tag:
                    break
                  case PUPPET.types.Payload.TagGroup:
                    break
                  case PUPPET.types.Payload.Post:
                    break
                  case PUPPET.types.Payload.WxxdProduct: {
                    const product = await this.WxxdProduct.find({ id: payloadId }) as unknown as undefined | WxxdProductImpl
                    await product?.ready(true)
                    break
                  }
                  case PUPPET.types.Payload.WxxdOrder: {
                    const order = await this.WxxdOrder.find({ id: payloadId }) as unknown as undefined | WxxdOrderImpl
                    await order?.ready(true)
                    break
                  }
                  case PUPPET.types.Payload.Call: {
                    /**
                     * Refresh the user-layer Call payload so getters (media /
                     * participants / endTime) reflect the new view. Whether
                     * the call is still alive is still decided by the
                     * call-event handler via __finalizeIfEnded; we do not
                     * touch the pool here, and we do not emit a synthetic
                     * user event — the UI is expected to read getters when
                     * it needs the value.
                     *
                     * IMPORTANT: do NOT call puppet.callPayloadDirty here.
                     * Under puppet-service that fires a gRPC DirtyPayload
                     * which the server bounces back as another `dirty`
                     * event, forming an infinite client⇄server feedback
                     * loop. Cache invalidation is already handled by the
                     * cache-mixin onDirty listener registered alongside.
                     */
                    const call = this.__callPool.get(payloadId)
                    if (call) {
                      try {
                        await call.ready(true)
                      } catch (e) {
                        this.log.warn(
                          'WechatyPuppetMixin',
                          'dirty(Call) ready failed for callId=%s: %s',
                          payloadId,
                          (e as Error).message,
                        )
                      }
                    }
                    break
                  }

                  case PUPPET.types.Payload.Unspecified:
                  default:
                    this.log.warn('unknown payload type: ' + payloadType)
                }
                this.emit('dirty', payloadId, payloadType)
              } catch (e) {
                this.emit('error', GError.from(e))
              }
            })
            break

          case 'login-url':
            puppet.on('login-url', (payload) => {
              this.emit('login-url', payload.url)
            })
            break

          case 'intent-comment':
            puppet.on('intent-comment', async ({ intentCommentId: id }) => {
              const payload = await this.puppet.intentCommentPayload(id)
              this.emit('intent-comment', payload)
            })
            break

          case 'wxxd-shop':
            puppet.on('wxxd-shop', async () => {
              const payload = await this.ImSpecific.getWxxdShop()
              this.emit('wxxd-shop', payload)
            })
            break

          case 'wxxd-product':
            puppet.on('wxxd-product', async ({ productId: id }) => {
              const payload = await this.WxxdProduct.find({ id })
              this.emit('wxxd-product', payload?.payload)
            })
            break

          case 'wxxd-order':
            puppet.on('wxxd-order', async ({ orderId: id }) => {
              const payload = await this.WxxdOrder.find({ id })
              this.emit('wxxd-order', payload?.payload)
            })
            break

          case 'call':
            puppet.on('call', async payload => {
              try {
                if (payload.signal === PUPPET.types.CallSignal.Invite) {
                  if (this.__callPool.has(payload.callId)) {
                    this.log.warn('WechatyPuppetMixin', '__setupPuppetEvents() duplicate Invite for callId=%s, ignoring', payload.callId)
                    return
                  }
                  const call = new (this.Call as any)({
                    id        : payload.callId,
                    direction : 'incoming' as const,
                  }) as CallImpl
                  await call.ready()
                  this.__callPool.set(call.id, call)
                  this.emit('call', call as any)
                  return
                }

                const call = this.__callPool.get(payload.callId)
                if (!call) {
                  // Under the protocol-mints-id model, signals for an unknown callId
                  // are expected within race windows (e.g. a Ringing ack arriving
                  // before callInvite returns) or after the Call has been finalized
                  // and removed from the pool. Drop silently — log.warn, not error.
                  this.log.warn('WechatyPuppetMixin', '__setupPuppetEvents() call event for unknown callId=%s, dropping', payload.callId)
                  return
                }

                const actor = await (this.Contact as typeof ContactImpl).find({ id: payload.contactId })
                if (!actor) {
                  this.log.warn('WechatyPuppetMixin', '__setupPuppetEvents() actor contact not found for callId=%s contactId=%s, dropping', payload.callId, payload.contactId)
                  return
                }

                call.__handleSignal(payload.signal, actor, payload.reason)

                switch (payload.signal) {
                  case PUPPET.types.CallSignal.Ringing:
                    this.emit('call-ringing', call as any)
                    break
                  case PUPPET.types.CallSignal.Accept:
                    this.emit('call-accept', call as any, actor as any)
                    break
                  case PUPPET.types.CallSignal.Reject:
                    this.emit('call-reject', call as any, actor as any, payload.reason)
                    await this.__finalizeIfEnded(call)
                    break
                  case PUPPET.types.CallSignal.Cancel:
                    this.emit('call-cancel', call as any, payload.reason)
                    // Cancel is a peer-side terminal action on the receiving side:
                    // the caller has withdrawn, so the local call necessarily ends.
                    await this.__finalizeIfEnded(call, /* force */ true)
                    break
                  case PUPPET.types.CallSignal.Hangup:
                    this.emit('call-hangup', call as any, actor as any, payload.reason)
                    await this.__finalizeIfEnded(call)
                    break
                  default:
                    break
                }
              } catch (e) {
                this.emit('error', GError.from(e))
              }
            })
            break

          default:
            /**
             * Check: The eventName here should have the type `never`
             */
            throw new Error('eventName ' + eventName + ' unsupported!')

        }
      }

      this.log.verbose('WechatyPuppetMixin', '__setupPuppetEvents() ... done')
    }

    /**
     * Decide whether a call has reached its terminal state and, if so, drive
     * the local lifecycle to ended by invoking {@link CallImpl.__markEnded},
     * which routes through __finalize and is responsible for emitting both
     * the object 'ended' and the bot 'call-ended' lifecycle events as well
     * as evicting the call from the pool. This method does NOT emit
     * 'call-ended' directly — that would risk a double-emit if a local
     * control path (reject/cancel/hangup) finalizes the call before the
     * puppet echo reaches here. The `__endedEmitted` sentinel inside
     * __finalize makes the joint behavior idempotent.
     *
     * Strategy:
     *   - `force=true` short-circuits when the caller already knows the call is
     *     over (Cancel from the receiver's perspective).
     *   - Otherwise, refresh the payload via dirty + ready and check
     *     `endTime`, with a short retry budget so transient puppet hiccups do
     *     not strand a Call in the pool.
     *   - As a last-resort heuristic, an ended-leaning signal (Reject / Hangup)
     *     on a strict 1v1 call (participants.length === 2: the starter plus
     *     exactly one invitee) is treated as terminal even if sync never
     *     recovered: in 1v1 the protocol has no other peer to keep the
     *     session alive. Other roster shapes (length 0/1/3+) fall through
     *     and wait for the next dirty signal — length<=1 is a stranded-but-
     *     recoverable shape (empty roster from a sync hiccup, or a multi-
     *     party call whose other members already left).
     */
    async __finalizeIfEnded (call: CallImpl, force = false): Promise<void> {
      let ended = force

      if (!ended) {
        for (let attempt = 0; attempt < 3 && !ended; attempt++) {
          try {
            await call.sync()
            ended = !!call.endTime()
          } catch (e) {
            this.log.warn(
              'WechatyPuppetMixin',
              '__finalizeIfEnded() sync attempt %d failed for callId=%s: %s',
              attempt + 1,
              call.id,
              (e as Error).message,
            )
          }
          if (!ended && attempt < 2) {
            await new Promise(resolve => setTimeout(resolve, 500))
          }
        }
      }

      if (!ended) {
        try {
          const participants = await call.participants()
          if (participants.length === 2) {
            this.log.warn(
              'WechatyPuppetMixin',
              '__finalizeIfEnded() 1v1 fallback after sync failure for callId=%s (rosterLength=%d)',
              call.id,
              participants.length,
            )
            ended = true
          } else {
            this.log.error(
              'WechatyPuppetMixin',
              '__finalizeIfEnded() sync failed, leaving callId=%s in pool for next dirty signal (rosterLength=%d)',
              call.id,
              participants.length,
            )
          }
        } catch (e) {
          this.log.error(
            'WechatyPuppetMixin',
            '__finalizeIfEnded() participants lookup failed for callId=%s: %s',
            call.id,
            (e as Error).message,
          )
        }
      }

      if (ended) {
        call.__markEnded()
      }
    }

  }

  return PuppetMixin
}

type PuppetMixin = ReturnType<typeof puppetMixin>

type ProtectedPropertyPuppetMixin =
  | '__authGeneration'
  | '__authTail'
  | '__tagTails'
  | '__enqueueTag'
  | '__authStopped'
  | '__authSequence'
  | '__projectedAuthSequence'
  | '__readyRevision'
  | '__readyCleanup'
  | '__readyPending'
  | '__clearReady'
  | '__resetAuth'
  | '__resetTagReads'
  | '__enqueueAuth'
  | '__assertAuthCurrent'
  | '__projectLogout'
  | '__observeProjection'
  | '__scheduleReady'
  | '__puppet'
  | '__callPool'
  | '__readyState'
  | '__setupPuppetEvents'
  | '__finalizeIfEnded'
  | '__loginIndicator'

export type {
  PuppetMixin,
  ProtectedPropertyPuppetMixin,
}
export {
  puppetMixin,
}
