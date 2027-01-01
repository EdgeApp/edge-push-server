import { expect } from 'chai'
import { utils, Wallet } from 'ethers'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'
import { base64 } from 'rfc4648'

import { PushTrigger } from '../src/types/pushTypes'
import { logger } from '../src/util/logger'
import { appKey, FakeServices, makeFakeServices } from './util/fakeServices'
import { knownFailure } from './util/knownFailure'
import {
  DaemonName,
  FakeChain,
  makeFakeChain,
  runPass,
  World
} from './util/triggerDaemons'

const slowWindowIssue = 'https://github.com/EdgeApp/edge-push-server/issues/89'

const lostPartIssue = 'https://github.com/EdgeApp/edge-push-server/issues/94'
const staleEventIssue = 'https://github.com/EdgeApp/edge-push-server/issues/90'

const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE

const address = utils.getAddress('0x' + '11'.repeat(20))
const otherAddress = utils.getAddress('0x' + '22'.repeat(20))
const tokenId = utils.getAddress('0x' + '33'.repeat(20))
const txid = utils.id('transaction')
const otherTxid = utils.id('other transaction')
const loginId = 'AAEC'
/** A made-up key, which only signs transactions for the fake chain. */
const wallet = new Wallet('0x' + '01'.repeat(32))

/** What the app asks for when its actions are done. */
const pushMessage = {
  title: 'Action Complete',
  body: 'Edge has finished working on your behalf.'
}
const pushTo = (token: string): object => ({ token, ...pushMessage, data: {} })

const oneEther = '1000000000000000000'
const overOneEther = '1000000000000000001'

const balanceTrigger: PushTrigger = {
  type: 'address-balance',
  pluginId: 'polygon',
  address,
  aboveAmount: oneEther
}
const confirmTrigger: PushTrigger = {
  type: 'tx-confirm',
  pluginId: 'polygon',
  confirmations: 3,
  txid
}
const priceTrigger: PushTrigger = {
  type: 'price-level',
  currencyPair: 'ETH_iso:USD',
  aboveRate: 2000
}

describe('trigger daemons', function () {
  const { level } = logger
  let chain: FakeChain
  let services: FakeServices
  let world: World

  before(function () {
    logger.level = 'silent'
  })
  after(function () {
    logger.level = level
  })
  beforeEach(async function () {
    chain = await makeFakeChain()
    services = makeFakeServices()
    world = { chain, prices: {} }
    for (const id of ['phone', 'tablet']) {
      services.putDoc('push-devices', {
        _id: id,
        created: new Date(0),
        visited: new Date(0),
        apiKey: appKey,
        deviceToken: `${id}-token`,
        // Neither of these is about the events people ask for:
        ignoreMarketing: true,
        ignorePriceChanges: true,
        loginIds: [loginId]
      } as any)
    }
  })
  afterEach(async function () {
    await chain.close()
  })

  /** Saves an event that waits for a trigger, and returns its id. */
  function addEvent(
    trigger: PushTrigger,
    opts: { ageMs?: number; [key: string]: unknown } = {}
  ): string {
    const { ageMs = MINUTE, ...rest } = opts
    const _id = new Date(Date.now() - ageMs).toISOString()
    services.putDoc('push-events', {
      _id,
      eventId: 'event',
      deviceId: 'phone',
      pushMessage,
      trigger,
      state: 'waiting',
      ...rest
    } as any)
    return _id
  }
  const getEvent = (id: string): any => services.getDoc('push-events', id)

  /**
   * Runs a daemon twice over an event. It must either push once and be done,
   * or leave the event waiting.
   */
  async function doesFire(
    daemon: DaemonName,
    trigger: PushTrigger
  ): Promise<boolean> {
    const id = addEvent(trigger)
    const start = new Date().toISOString()
    expect(await runPass(daemon, services, world)).deep.equals([])
    const pushes = await services.deliver()
    const { state, triggered } = getEvent(id)

    expect(await runPass(daemon, services, world)).deep.equals([])
    expect(await services.deliver()).deep.equals([])

    if (pushes.length === 0) {
      expect(state).equals('waiting')
      expect(triggered).equals(undefined)
      return false
    }
    expect(pushes).deep.equals([pushTo('phone-token')])
    expect(state).equals('triggered')
    expect(triggered >= start && triggered <= new Date().toISOString()).equals(
      true
    )
    return true
  }

  describe('balanceDaemon', function () {
    const above = oneEther
    const below = oneEther
    const cases: Array<[string, string, object, boolean]> = [
      ['at the upper amount', oneEther, { aboveAmount: above }, true],
      ['above the upper amount', overOneEther, { aboveAmount: above }, true],
      // One Wei apart, which is the same number in floating point:
      ['one Wei too low', oneEther, { aboveAmount: overOneEther }, false],
      ['at the lower amount', oneEther, { belowAmount: below }, true],
      ['below the lower amount', '5', { belowAmount: below }, true],
      ['one Wei too high', overOneEther, { belowAmount: below }, false]
    ]
    for (const [name, balance, limits, fires] of cases) {
      it(`${fires ? 'pushes' : 'stays silent'} ${name}`, async function () {
        chain.balances[address] = balance
        const trigger: any = {
          ...balanceTrigger,
          aboveAmount: undefined,
          ...limits
        }
        expect(await doesFire('balanceDaemon', trigger)).equals(fires)
      })
    }

    it("reads a token's balance instead of the chain's own", async function () {
      const trigger: PushTrigger = { ...balanceTrigger, tokenId }
      chain.balances[address] = overOneEther
      chain.tokenBalances[tokenId] = { [address]: '0' }
      expect(await doesFire('balanceDaemon', trigger)).equals(false)

      chain.tokenBalances[tokenId] = { [address]: oneEther }
      await runPass('balanceDaemon', services, world)
      expect(await services.deliver()).deep.equals([pushTo('phone-token')])
    })

    it('stays silent for a chain the server does not know', async function () {
      chain.balances[address] = oneEther
      const trigger = { ...balanceTrigger, pluginId: 'nowhere' }
      expect(await doesFire('balanceDaemon', trigger)).equals(false)
    })

    it('checks an event less often as it ages', async function () {
      const read = async (iteration: number): Promise<string[]> => {
        chain.lookups = []
        await runPass('balanceDaemon', services, world, iteration)
        return chain.lookups
      }
      const ages = { fresh: 0.5 * DAY, older: 1.5 * DAY, oldest: 3 * DAY }
      const addresses = Object.values(ages).map((ageMs, i) => {
        const address = utils.getAddress('0x' + `4${i}`.repeat(20))
        chain.balances[address] = '0'
        addEvent({ ...balanceTrigger, address }, { ageMs })
        return address
      })
      const [fresh, older, oldest] = addresses
      expect(await read(1)).deep.equals([fresh])
      expect(await read(2)).deep.equals([older, fresh])
      expect(await read(3)).deep.equals([fresh])
      expect(await read(4)).deep.equals([oldest, older, fresh])

      // The first pass after a start:
      expect(await read(0)).deep.equals([oldest, older, fresh])
    })
  })

  describe('confirmationDaemon', function () {
    // The chain is at block 1000, and the app wants three confirmations:
    const cases: Array<[string, number | null | undefined, boolean]> = [
      ['at the third confirmation', 998, true],
      ['after the third confirmation', 900, true],
      ['at the second confirmation', 999, false],
      ['while the transaction is pending', null, false],
      ['while the chain does not know the transaction', undefined, false]
    ]
    for (const [name, block, fires] of cases) {
      it(`${fires ? 'pushes' : 'stays silent'} ${name}`, async function () {
        if (block !== undefined) chain.transactions[txid] = block
        const fired = await doesFire('confirmationDaemon', confirmTrigger)
        expect(fired).equals(fires)
      })
    }

    it('stays silent for a chain the server does not know', async function () {
      chain.transactions[txid] = 900
      const trigger = { ...confirmTrigger, pluginId: 'nowhere' }
      expect(await doesFire('confirmationDaemon', trigger)).equals(false)
    })

    /** Says whether an iteration checks an event of some age. */
    async function isChecked(
      ageMs: number,
      iteration: number
    ): Promise<boolean> {
      addEvent(confirmTrigger, { ageMs })
      await runPass('confirmationDaemon', services, world, iteration)
      return chain.lookups.length > 0
    }

    it('checks a new event every time', async function () {
      expect(await isChecked(5 * MINUTE, 1)).equals(true)
    })

    it('checks an older event every other time', async function () {
      expect(await isChecked(15 * MINUTE, 2)).equals(true)
    })

    it('forgets an event after a year', async function () {
      expect(await isChecked(366 * DAY, 1)).equals(false)
    })

    knownFailure(
      slowWindowIssue,
      'skips an older event every other time',
      async function () {
        const checked = await isChecked(15 * MINUTE, 1)
        return () => {
          expect(checked).equals(false)
        }
      }
    )

    knownFailure(
      slowWindowIssue,
      'forgets an event after a year, also when it has just started',
      async function () {
        const checked = await isChecked(366 * DAY, 0)
        return () => {
          expect(checked).equals(false)
        }
      }
    )
  })

  describe('priceLevelDaemon', function () {
    const cases: Array<[string, number | undefined, object, boolean]> = [
      ['above the upper price', 2000.01, { aboveRate: 2000 }, true],
      ['at the upper price', 2000, { aboveRate: 2000 }, false],
      ['below the lower price', 1999.99, { belowRate: 2000 }, true],
      ['at the lower price', 2000, { belowRate: 2000 }, false],
      ['without a price', undefined, { belowRate: 2000 }, false]
    ]
    for (const [name, price, limits, fires] of cases) {
      it(`${fires ? 'pushes' : 'stays silent'} ${name}`, async function () {
        if (price != null) world.prices['ETH_iso:USD'] = price
        const trigger: any = {
          ...priceTrigger,
          aboveRate: undefined,
          ...limits
        }
        expect(await doesFire('priceLevelDaemon', trigger)).equals(fires)
      })
    }
  })

  describe('events', function () {
    it('push to every device of a login', async function () {
      chain.balances[address] = oneEther
      addEvent(balanceTrigger, { deviceId: undefined, loginId })
      await runPass('balanceDaemon', services, world)
      expect(await services.deliver()).deep.equals([
        pushTo('phone-token'),
        pushTo('tablet-token')
      ])
    })

    it('wait for all their triggers, and remember the ones they saw', async function () {
      const id = addEvent({
        type: 'all',
        triggers: [priceTrigger, confirmTrigger]
      })
      world.prices['ETH_iso:USD'] = 2100
      await runPass('priceLevelDaemon', services, world)
      expect(await services.deliver()).deep.equals([])
      expect(getEvent(id).state).equals('waiting')

      // The price falls back before the transaction confirms,
      // and the other daemon is the one to see that:
      world.prices['ETH_iso:USD'] = 1900
      await runPass('confirmationDaemon', services, world)
      expect(await services.deliver()).deep.equals([])
      chain.transactions[txid] = 998
      await runPass('confirmationDaemon', services, world)
      expect(await services.deliver()).deep.equals([pushTo('phone-token')])
      expect(getEvent(id).state).equals('triggered')

      await runPass('priceLevelDaemon', services, world)
      expect(await services.deliver()).deep.equals([])
    })

    it('wait for all their triggers in any order', async function () {
      addEvent({ type: 'all', triggers: [priceTrigger, confirmTrigger] })
      chain.transactions[txid] = 998
      await runPass('confirmationDaemon', services, world)
      expect(await services.deliver()).deep.equals([])

      world.prices['ETH_iso:USD'] = 2100
      await runPass('priceLevelDaemon', services, world)
      expect(await services.deliver()).deep.equals([pushTo('phone-token')])
    })

    for (const [name, reached] of [
      ['first', txid],
      ['second', otherTxid]
    ]) {
      it(`fire on the ${name} of any two triggers`, async function () {
        const id = addEvent({
          type: 'any',
          triggers: [confirmTrigger, { ...confirmTrigger, txid: otherTxid }]
        })
        await runPass('confirmationDaemon', services, world)
        expect(await services.deliver()).deep.equals([])

        chain.transactions[reached] = 900
        await runPass('confirmationDaemon', services, world)
        expect(await services.deliver()).deep.equals([pushTo('phone-token')])
        expect(getEvent(id).state).equals('triggered')
      })
    }

    const failures: Array<{
      daemon: DaemonName
      broken: PushTrigger
      working: PushTrigger
      breakDown: () => void
      repair: () => void
    }> = [
      {
        daemon: 'balanceDaemon',
        broken: { ...balanceTrigger, address: otherAddress },
        working: balanceTrigger,
        breakDown() {
          chain.balances = { [address]: oneEther, [otherAddress]: oneEther }
          chain.broken = [otherAddress]
        },
        repair() {
          chain.broken = []
        }
      },
      {
        daemon: 'confirmationDaemon',
        broken: { ...confirmTrigger, txid: otherTxid },
        working: confirmTrigger,
        breakDown() {
          chain.transactions = { [txid]: 900, [otherTxid]: 900 }
          chain.broken = [otherTxid]
        },
        repair() {
          chain.broken = []
        }
      },
      {
        daemon: 'priceLevelDaemon',
        broken: { ...priceTrigger, currencyPair: 'BTC_iso:USD' },
        working: priceTrigger,
        breakDown() {
          const error = new Error('The rates server is down')
          world.prices = { 'ETH_iso:USD': 2100, 'BTC_iso:USD': error }
        },
        repair() {
          world.prices['BTC_iso:USD'] = 2100
        }
      }
    ]
    for (const { daemon, broken, working, breakDown, repair } of failures) {
      it(`do not stop the ${daemon} when one cannot be checked`, async function () {
        const brokenId = addEvent(broken, { ageMs: 2 * MINUTE })
        addEvent(working)
        breakDown()
        const warnings = await runPass(daemon, services, world)
        expect(warnings.length).equals(1)
        expect(await services.deliver()).deep.equals([pushTo('phone-token')])
        expect(getEvent(brokenId).state).equals('waiting')

        repair()
        await runPass(daemon, services, world)
        expect(await services.deliver()).deep.equals([pushTo('phone-token')])
        expect(getEvent(brokenId).state).equals('triggered')
      })
    }

    knownFailure(
      staleEventIssue,
      'push once when two daemons see them at the same time',
      async function () {
        const id = addEvent({
          type: 'any',
          triggers: [balanceTrigger, confirmTrigger]
        })
        chain.balances[address] = oneEther
        chain.transactions[txid] = 900
        await runPass(['balanceDaemon', 'confirmationDaemon'], services, world)
        expect(getEvent(id).state).equals('triggered')
        const pushes = await services.deliver()
        return () => {
          expect(pushes).deep.equals([pushTo('phone-token')])
        }
      }
    )

    knownFailure(
      staleEventIssue,
      'stay silent when they are removed while a daemon checks them',
      async function () {
        const id = addEvent(balanceTrigger)
        Object.defineProperty(chain.balances, address, {
          get() {
            const event = getEvent(id)
            services.putDoc('push-events', { ...event, state: 'cancelled' })
            return oneEther
          }
        })
        await runPass('balanceDaemon', services, world)
        const pushes = await services.deliver()
        return () => {
          expect(pushes).deep.equals([])
          expect(getEvent(id).state).equals('cancelled')
        }
      }
    )

    it('wait for the next pass when the queue refuses their push', async function () {
      const id = addEvent(balanceTrigger)
      chain.balances[address] = oneEther
      const { queue } = services.connections as { queue: any }
      const { publish } = queue
      queue.publish = async () => {
        throw new Error('The queue is down')
      }
      const warnings = await runPass('balanceDaemon', services, world)
      expect(warnings.length).equals(1)
      expect(getEvent(id).state).equals('waiting')

      queue.publish = publish
      await runPass('balanceDaemon', services, world)
      expect(await services.deliver()).deep.equals([pushTo('phone-token')])
      expect(getEvent(id).state).equals('triggered')
    })

    knownFailure(
      lostPartIssue,
      'remember a trigger they saw when another cannot be checked',
      async function () {
        const id = addEvent({
          type: 'all',
          triggers: [priceTrigger, confirmTrigger]
        })
        world.prices['ETH_iso:USD'] = 2100
        chain.broken = [txid]
        await runPass('priceLevelDaemon', services, world)
        expect(getEvent(id).state).equals('waiting')

        world.prices['ETH_iso:USD'] = 1900
        chain.broken = []
        chain.transactions[txid] = 998
        await runPass('confirmationDaemon', services, world)
        const pushes = await services.deliver()
        return () => {
          expect(pushes).deep.equals([pushTo('phone-token')])
        }
      }
    )

    knownFailure(
      lostPartIssue,
      'fire on any trigger when another cannot be checked',
      async function () {
        addEvent({ type: 'any', triggers: [confirmTrigger, priceTrigger] })
        world.prices['ETH_iso:USD'] = 2100
        chain.broken = [txid]
        await runPass('priceLevelDaemon', services, world)
        const pushes = await services.deliver()
        return () => {
          expect(pushes).deep.equals([pushTo('phone-token')])
        }
      }
    )

    it('fire without a push when they have no message', async function () {
      // The app only gives a message to the last step of an action:
      const rawTx = await wallet.signTransaction({
        chainId: 137,
        gasLimit: 21000,
        gasPrice: 1,
        nonce: 0,
        to: address,
        value: 1
      })
      const id = addEvent(confirmTrigger, {
        broadcastTxs: [
          {
            pluginId: 'polygon',
            rawTx: base64.stringify(utils.arrayify(rawTx))
          }
        ],
        pushMessage: undefined
      })
      chain.transactions[txid] = 998
      await runPass('confirmationDaemon', services, world)
      expect(services.queue).deep.equals([])
      expect(chain.broadcast).deep.equals([rawTx])
      expect(getEvent(id).state).equals('triggered')
    })

    it('stay removed when a daemon saves what it saw', async function () {
      const id = addEvent({
        type: 'all',
        triggers: [priceTrigger, confirmTrigger]
      })
      world.prices['ETH_iso:USD'] = 2100
      Object.defineProperty(chain.transactions, txid, {
        get() {
          const event = getEvent(id)
          services.putDoc('push-events', { ...event, state: 'cancelled' })
          return null
        }
      })
      await runPass('priceLevelDaemon', services, world)
      expect(Array.isArray(getEvent(id).triggered)).equals(true)

      chain.transactions = { [txid]: 998 }
      await runPass('confirmationDaemon', services, world)
      expect(await services.deliver()).deep.equals([])
      expect(getEvent(id).state).equals('cancelled')
    })

    it('broadcast their transactions once, and keep the errors', async function () {
      const [refused, accepted] = await Promise.all(
        [0, 1].map(
          async nonce =>
            await wallet.signTransaction({
              chainId: 137,
              gasLimit: 21000,
              gasPrice: 1,
              nonce,
              to: address,
              value: 1
            })
        )
      )
      chain.refused = [refused]
      const toRawTx = (hex: string): string =>
        base64.stringify(utils.arrayify(hex))
      const id = addEvent(confirmTrigger, {
        broadcastTxs: [
          { pluginId: 'nowhere', rawTx: toRawTx(accepted) },
          { pluginId: 'polygon', rawTx: toRawTx(refused) },
          { pluginId: 'polygon', rawTx: toRawTx(accepted) }
        ]
      })

      await runPass('confirmationDaemon', services, world)
      expect(chain.broadcast).deep.equals([])

      chain.transactions[txid] = 998
      await runPass('confirmationDaemon', services, world)
      await runPass('confirmationDaemon', services, world)
      expect(chain.broadcast).deep.equals([accepted])
      expect(await services.deliver()).deep.equals([pushTo('phone-token')])

      const { broadcastTxErrors, state } = getEvent(id)
      expect(state).equals('triggered')
      expect(broadcastTxErrors.length).equals(3)
      expect(broadcastTxErrors[0]).equals('No pluginId "nowhere"')
      expect(broadcastTxErrors[1]).includes('nonce')
      expect(broadcastTxErrors[2]).equals(null)
    })
  })
})
