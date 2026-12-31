import { expect } from 'chai'
import { after, before, describe, it } from 'mocha'

import { handleMessage } from '../src/daemons/publishDaemon'
import * as runDaemonModule from '../src/daemons/runDaemon'
import { DbConnections } from '../src/db/dbConnections'
import { logger } from '../src/util/logger'
import { makePushSender } from '../src/util/pushSender'

type DaemonLoop = Parameters<typeof runDaemonModule.runDaemon>[0]

const MINUTE = 60 * 1000

/** In minutes, as the prices below are. */
const HOUR = 60
const DAY = 24 * HOUR

/** The app's two thresholds, in percent. It leaves out one that is off. */
const bothAlerts: Thresholds = { dailyChange: 10, hourlyChange: 3 }
interface Thresholds {
  dailyChange?: number
  hourlyChange?: number
}

/**
 * What the app registers when someone turns on both alerts for bitcoin.
 * The daemon picks one of the sentences, and fills in the numbers.
 */
const priceEvent = {
  _id: '2026-01-01T00:00:00.000Z',
  _rev: '1-a',
  eventId: 'BTC',
  deviceId: 'device',
  pushMessage: {
    title: 'Price Alert',
    body: '#direction#',
    data: { type: 'price-change', pluginId: 'bitcoin' }
  },
  trigger: {
    type: 'price-change',
    pluginId: 'bitcoin',
    currencyPair: 'BTC_iso:USD',
    directions: [
      '📈 Bitcoin (BTC) is up +#change#% to $#to_price# in the last hour.',
      '📉 Bitcoin (BTC) is down #change#% to $#to_price# in the last hour.',
      '📈 Bitcoin (BTC) is up +#change#% to $#to_price# in the last 24 hours.',
      '📉 Bitcoin (BTC) is down #change#% to $#to_price# in the last 24 hours.'
    ],
    ...bothAlerts
  },
  state: 'waiting'
}

const device = {
  _id: 'device',
  _rev: '1-a',
  created: '2026-01-01T00:00:00.000Z',
  visited: '2026-01-01T00:00:00.000Z',
  apiKey: 'demo-api-key',
  deviceToken: 'device-token',
  // A price alert is not marketing, so this must not stop one:
  ignoreMarketing: true,
  loginIds: []
}

/** One run of the daemon. */
interface Pass {
  /** How long after the pass before this one. Defaults to right after. */
  minutesLater?: number

  /**
   * Bitcoin's price, by how many minutes ago it was. The rates server has
   * none for a `null`, and fails with an `Error`.
   * The daemons must not ask for any other time.
   */
  prices: { [minutesAgo: number]: number | null | Error }

  /** The warnings that the daemons log, in order. */
  warnings?: string[]

  /** CouchDB fails to save the event. */
  saveFails?: boolean
}

interface Setup {
  thresholds?: Thresholds
  ignorePriceChanges?: boolean
}

/**
 * Runs the price daemon and then the publish daemon over the event above,
 * once for each pass. Returns the alerts each pass delivered.
 */
async function runPasses(
  loop: DaemonLoop,
  passes: Pass[],
  setup: Setup = {}
): Promise<string[][]> {
  const { thresholds = bothAlerts, ignorePriceChanges = false } = setup
  const { directions, pluginId, currencyPair, type } = priceEvent.trigger

  // CouchDB, with one event and one device:
  let saveFails = false
  let eventDoc: {
    _id: string
    _rev: string
    state: string
    triggered?: string
  } = {
    ...priceEvent,
    trigger: { type, pluginId, currencyPair, directions, ...thresholds }
  } as any
  const dbs: { [name: string]: unknown } = {
    'push-events': {
      async view(design: string, view: string, params: { skip?: number }) {
        expect([design, view]).deep.equals(['price-change', 'price-change'])
        const isDone = eventDoc.state !== 'waiting' || (params.skip ?? 0) > 0
        const row = { id: priceEvent._id, key: priceEvent._id, doc: eventDoc }
        return { rows: isDone ? [] : [row] }
      },
      async insert(doc: typeof eventDoc) {
        if (saveFails) throw new Error('No database')
        // CouchDB would keep any other id as an event of its own:
        expect([doc._id, doc._rev]).deep.equals([eventDoc._id, eventDoc._rev])
        const rev = `${parseInt(doc._rev) + 1}-b`
        eventDoc = { ...doc, _rev: rev }
        return { ok: true, rev }
      }
    },
    'push-devices': {
      async get(id: string) {
        expect(id).equals(device._id)
        return { ...device, ignorePriceChanges }
      }
    }
  }
  const use = (name: string): unknown => dbs[name]

  // RabbitMQ:
  const queue: string[] = []
  const connections = {
    couch: { use, db: { use } },
    queue: {
      async publish(body: string) {
        queue.push(body)
      }
    }
  } as unknown as DbConnections

  const out: string[][] = []
  for (const pass of passes) {
    const { minutesLater = 0, prices, warnings = [] } = pass
    saveFails = pass.saveFails ?? false

    // Instead of waiting, move the last alert back in time:
    if (eventDoc.triggered != null) {
      const triggered = Date.parse(eventDoc.triggered) - minutesLater * MINUTE
      eventDoc.triggered = new Date(triggered).toISOString()
    }

    // The daemons log what the fakes throw, so keep what they were asked for
    // and check it afterwards:
    const pairs: string[] = []
    const unknownAges: number[] = []
    const messages: any[] = []

    const logged: string[] = []
    logger.warn = ({ msg, id, err }: any) => {
      expect(id).equals(priceEvent._id)
      expect(err).instanceOf(Error)
      logged.push(msg)
    }

    const start = Date.now()
    await loop({
      iteration: 0,
      connections,
      heartbeat() {},
      plugins: {},
      rates: {
        async getRate(currencyPair: string, date: Date) {
          pairs.push(currencyPair)
          const minutesAgo = (start - date.valueOf()) / MINUTE
          const price = prices[Math.round(minutesAgo)]
          if (price === undefined) unknownAges.push(minutesAgo)
          if (price instanceof Error) throw price
          return price ?? null
        },
        trimCache() {}
      },
      sender: makePushSender(connections)
    })

    for (const body of queue.splice(0)) {
      await handleMessage(
        {
          connections,
          captureOnly: false,
          async getSender(_connections, apiKey) {
            expect(apiKey).equals(device.apiKey)
            // Firebase:
            return {
              async send(message: any) {
                messages.push(message)
                return 'sent'
              }
            }
          }
        },
        { ack: async () => {}, bodyToString: () => body, properties: {} }
      )
    }

    const isOn = Object.keys(thresholds).length > 0
    expect([...new Set(pairs)]).deep.equals(isOn ? [currencyPair] : [])
    expect(unknownAges).deep.equals([])
    expect(logged).deep.equals(warnings)
    for (const { data, notification, token } of messages) {
      expect(token).equals(device.deviceToken)
      expect(notification.title).equals(priceEvent.pushMessage.title)
      expect(data).deep.equals(priceEvent.pushMessage.data)
    }
    out.push(messages.map(message => message.notification.body))
  }
  return out
}

describe('priceChangeDaemon', function () {
  const { level } = logger
  let loop: DaemonLoop

  before(function () {
    logger.level = 'silent'

    // The daemon starts itself as soon as it is imported,
    // so take its loop from the runner instead of running it:
    const mutableModule = runDaemonModule as {
      runDaemon: (callback: DaemonLoop) => void
    }
    const realRunDaemon = mutableModule.runDaemon
    mutableModule.runDaemon = callback => {
      loop = callback
    }
    try {
      require('../src/daemons/priceChangeDaemon')
    } finally {
      mutableModule.runDaemon = realRunDaemon
    }
  })
  after(function () {
    logger.level = level
  })

  interface Case {
    name: string
    setup?: Setup
    prices: Pass['prices']
    alerts: string[]
    warnings?: string[]
    saveFails?: boolean
  }

  // TestRail case C780527 covers the thresholds:
  const thresholdCases: Case[] = [
    {
      name: 'alerts at a rise of 3% within an hour',
      prices: { 0: 103, [HOUR]: 100, [DAY]: 98 },
      alerts: ['📈 Bitcoin (BTC) is up +3.00% to $103.00 in the last hour.']
    },
    {
      name: 'alerts at a fall of 3% within an hour',
      prices: { 0: 97, [HOUR]: 100, [DAY]: 102 },
      alerts: ['📉 Bitcoin (BTC) is down -3.00% to $97.00 in the last hour.']
    },
    {
      name: 'stays silent below 3% within an hour',
      prices: { 0: 102.9, [HOUR]: 100, [DAY]: 98 },
      alerts: []
    },
    {
      name: 'alerts at a rise of 10% within a day',
      prices: { 0: 110, [HOUR]: 109, [DAY]: 100 },
      alerts: [
        '📈 Bitcoin (BTC) is up +10.00% to $110.00 in the last 24 hours.'
      ]
    },
    {
      name: 'alerts at a fall of 10% within a day',
      prices: { 0: 90, [HOUR]: 91, [DAY]: 100 },
      alerts: [
        '📉 Bitcoin (BTC) is down -10.00% to $90.00 in the last 24 hours.'
      ]
    },
    {
      name: 'stays silent below 10% within a day',
      prices: { 0: 109.9, [HOUR]: 109, [DAY]: 100 },
      alerts: []
    },
    {
      name: 'sends one alert when both thresholds are crossed',
      prices: { 0: 112, [HOUR]: 100, [DAY]: 100 },
      alerts: [
        '📈 Bitcoin (BTC) is up +12.00% to $112.00 in the last 24 hours.'
      ]
    },
    {
      name: 'alerts within an hour when only the hourly alert is on',
      setup: { thresholds: { hourlyChange: 3 } },
      prices: { 0: 103, [HOUR]: 100, [DAY]: 98 },
      alerts: ['📈 Bitcoin (BTC) is up +3.00% to $103.00 in the last hour.']
    },
    {
      name: 'alerts within a day when only the daily alert is on',
      setup: { thresholds: { dailyChange: 10 } },
      prices: { 0: 110, [HOUR]: 109, [DAY]: 100 },
      alerts: [
        '📈 Bitcoin (BTC) is up +10.00% to $110.00 in the last 24 hours.'
      ]
    },
    {
      name: 'ignores a change within a day when only the hourly alert is on',
      setup: { thresholds: { hourlyChange: 3 } },
      prices: { 0: 110, [HOUR]: 109, [DAY]: 100 },
      alerts: []
    },
    {
      name: 'ignores a change within an hour when only the daily alert is on',
      setup: { thresholds: { dailyChange: 10 } },
      prices: { 0: 103, [HOUR]: 100, [DAY]: 98 },
      alerts: []
    },
    {
      name: 'stays silent when the rates server has no earlier price',
      prices: { 0: 103, [HOUR]: null, [DAY]: null },
      alerts: []
    },
    {
      name: 'stays silent on a device that ignores price changes',
      setup: { ignorePriceChanges: true },
      prices: { 0: 103, [HOUR]: 100, [DAY]: 98 },
      alerts: []
    }
  ]
  const noHourPrice = new Error('No price an hour ago')
  const noDayPrice = new Error('No price a day ago')
  const otherCases: Case[] = [
    {
      name: "shows a cheap coin's price with enough digits to read",
      prices: { 0: 0.0000112, [HOUR]: 0.00001, [DAY]: 0.0000111 },
      alerts: ['📈 Bitcoin (BTC) is up +12.00% to $0.0000112 in the last hour.']
    },
    {
      name: 'stays silent when the earlier price is zero',
      prices: { 0: 5, [HOUR]: 0, [DAY]: 0 },
      alerts: []
    },
    {
      name: 'stays silent when the price stays at zero',
      prices: { 0: 0, [HOUR]: 0, [DAY]: 0 },
      alerts: []
    },
    {
      name: 'stays silent when a price is not a number',
      prices: { 0: NaN, [HOUR]: 100, [DAY]: 100 },
      alerts: []
    },
    {
      name: 'alerts at a fall to zero',
      prices: { 0: 0, [HOUR]: 100, [DAY]: 100 },
      alerts: [
        '📉 Bitcoin (BTC) is down -100.00% to $0.00 in the last 24 hours.'
      ]
    },
    {
      name: 'checks nothing when the current price fails',
      prices: { 0: new Error('No current price') },
      alerts: [],
      warnings: ['Failed event']
    },
    {
      name: 'still checks the hour when the daily check fails',
      prices: { 0: 103, [HOUR]: 100, [DAY]: noDayPrice },
      alerts: ['📈 Bitcoin (BTC) is up +3.00% to $103.00 in the last hour.'],
      warnings: ['Failed day price check']
    },
    {
      name: 'names the hourly check when it fails',
      prices: { 0: 103, [HOUR]: noHourPrice, [DAY]: 100 },
      alerts: [],
      warnings: ['Failed hour price check']
    },
    {
      name: 'names both checks when both fail',
      prices: { 0: 103, [HOUR]: noHourPrice, [DAY]: noDayPrice },
      alerts: [],
      warnings: ['Failed day price check', 'Failed hour price check']
    },
    {
      name: 'reads no daily price when only the hourly alert is on',
      setup: { thresholds: { hourlyChange: 3 } },
      prices: { 0: 103, [HOUR]: 100 },
      alerts: ['📈 Bitcoin (BTC) is up +3.00% to $103.00 in the last hour.']
    },
    {
      name: 'reads no hourly price when only the daily alert is on',
      setup: { thresholds: { dailyChange: 10 } },
      prices: { 0: 105, [DAY]: 100 },
      alerts: []
    },
    {
      name: 'reads no price when both alerts are off',
      setup: { thresholds: {} },
      prices: {},
      alerts: []
    },
    {
      name: 'sends one alert when saving it fails',
      prices: { 0: 112, [HOUR]: 100, [DAY]: 100 },
      saveFails: true,
      alerts: [
        '📈 Bitcoin (BTC) is up +12.00% to $112.00 in the last 24 hours.'
      ],
      warnings: ['Failed day price check']
    }
  ]
  const cases: Case[] = [
    ...thresholdCases.map(row => ({ ...row, name: `C780527: ${row.name}` })),
    ...otherCases
  ]
  for (const { name, setup, alerts, ...pass } of cases) {
    it(name, async function () {
      expect(await runPasses(loop, [pass], setup)).deep.equals([alerts])
    })
  }

  it('alerts again when the price moves on after a fall to zero', async function () {
    const passes: Pass[] = [
      { prices: { 0: 0, [HOUR]: 100, [DAY]: 100 } },
      { minutesLater: 10, prices: { 0: 100, 10: 0 } },
      { minutesLater: 10, prices: { 0: 104, 10: 100 } }
    ]
    expect(await runPasses(loop, passes)).deep.equals([
      ['📉 Bitcoin (BTC) is down -100.00% to $0.00 in the last 24 hours.'],
      [],
      ['📈 Bitcoin (BTC) is up +4.00% to $104.00 in the last hour.']
    ])
  })

  it('alerts again after a zero that lasts longer than the only period', async function () {
    const passes: Pass[] = [
      { prices: { 0: 0, [HOUR]: 100 } },
      { minutesLater: 2 * HOUR, prices: { 0: 100, [HOUR]: 0 } },
      { minutesLater: 10, prices: { 0: 104, 10: 100 } }
    ]
    const setup = { thresholds: { hourlyChange: 3 } }
    expect(await runPasses(loop, passes, setup)).deep.equals([
      ['📉 Bitcoin (BTC) is down -100.00% to $0.00 in the last hour.'],
      [],
      ['📈 Bitcoin (BTC) is up +4.00% to $104.00 in the last hour.']
    ])
  })

  it('alerts again after a zero that lasts longer than a day', async function () {
    const passes: Pass[] = [
      { prices: { 0: 0, [HOUR]: 100, [DAY]: 100 } },
      { minutesLater: 25 * HOUR, prices: { 0: 100, [HOUR]: 0, [DAY]: 0 } },
      { minutesLater: 10, prices: { 0: 50, 10: 100 } }
    ]
    expect(await runPasses(loop, passes)).deep.equals([
      ['📉 Bitcoin (BTC) is down -100.00% to $0.00 in the last 24 hours.'],
      [],
      ['📉 Bitcoin (BTC) is down -50.00% to $50.00 in the last 24 hours.']
    ])
  })

  it('checks the hour when only the last alert was at zero', async function () {
    const passes: Pass[] = [
      { prices: { 0: 0, [HOUR]: 100, [DAY]: 100 } },
      {
        minutesLater: 5 * HOUR,
        prices: { 0: 110, [HOUR]: 100, [5 * HOUR]: 0 }
      }
    ]
    expect(await runPasses(loop, passes)).deep.equals([
      ['📉 Bitcoin (BTC) is down -100.00% to $0.00 in the last 24 hours.'],
      ['📈 Bitcoin (BTC) is up +10.00% to $110.00 in the last hour.']
    ])
  })

  it('measures the day from an hourly alert, even after a failed daily check', async function () {
    const passes: Pass[] = [
      {
        prices: { 0: 112, [HOUR]: 108, [DAY]: noDayPrice },
        warnings: ['Failed day price check']
      },
      { minutesLater: 10, prices: { 0: 112, 10: 112 } }
    ]
    expect(await runPasses(loop, passes)).deep.equals([
      ['📈 Bitcoin (BTC) is up +3.70% to $112.00 in the last hour.'],
      []
    ])
  })

  it('C780527: does not repeat an alert for the same change', async function () {
    const prices = { 0: 103, [HOUR]: 100, [DAY]: 100 }
    expect(await runPasses(loop, [{ prices }, { prices }])).deep.equals([
      ['📈 Bitcoin (BTC) is up +3.00% to $103.00 in the last hour.'],
      []
    ])
  })

  it('C780527: alerts again when the price moves on after an alert', async function () {
    const passes: Pass[] = [
      { prices: { 0: 103, [HOUR]: 100, [DAY]: 100 } },
      { minutesLater: 30, prices: { 0: 107, 30: 103 } }
    ]
    expect(await runPasses(loop, passes)).deep.equals([
      ['📈 Bitcoin (BTC) is up +3.00% to $103.00 in the last hour.'],
      ['📈 Bitcoin (BTC) is up +3.88% to $107.00 in the last hour.']
    ])
  })
  it('C780527: ignores what changed before the period, since an old alert', async function () {
    const passes: Pass[] = [
      { prices: { 0: 103, [HOUR]: 100, [DAY]: 100 } },
      {
        minutesLater: 2 * DAY,
        prices: { 0: 120, [HOUR]: 119, [DAY]: 118, [2 * DAY]: 103 }
      }
    ]
    expect(await runPasses(loop, passes)).deep.equals([
      ['📈 Bitcoin (BTC) is up +3.00% to $103.00 in the last hour.'],
      []
    ])
  })
})
