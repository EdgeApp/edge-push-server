import { expect } from 'chai'
import http from 'http'
import { after, before, beforeEach, describe, it } from 'mocha'
import { AddressInfo } from 'net'

import { syncedServices } from '../src/db/couchSettings'
import { makeRatesCache, RatesCache } from '../src/util/ratesCache'

const NOW = new Date('2026-01-02T12:02:00.000Z')
const HOUR_AGO = new Date('2026-01-02T11:02:00.000Z')
const DAY_AGO = new Date('2026-01-01T12:02:00.000Z')
const NEXT_SLOT = new Date('2026-01-02T12:05:00.000Z')

describe('ratesCache', function () {
  const { ratesServer } = syncedServices.doc

  /** What the server answers: a rate, none, or HTTP 500. */
  let reply: string | null | 'fails'
  let requests: string[]
  let rates: RatesCache

  const server = http.createServer((req, res) => {
    const { searchParams } = new URL(req.url ?? '', 'http://127.0.0.1')
    const currencyPair = searchParams.get('currency_pair')
    const date = searchParams.get('date')
    requests.push(`${currencyPair ?? ''} ${date ?? ''}`)

    if (reply === 'fails') {
      res.statusCode = 500
      res.end('Internal error')
      return
    }
    res.end(
      JSON.stringify({ currency_pair: currencyPair, date, exchangeRate: reply })
    )
  })

  before(async function () {
    await new Promise<void>(resolve =>
      server.listen(0, '127.0.0.1', () => resolve())
    )
    const { port } = server.address() as AddressInfo
    syncedServices.doc.ratesServer = `http://127.0.0.1:${port}`
  })
  after(async function () {
    syncedServices.doc.ratesServer = ratesServer
    await new Promise(resolve => server.close(resolve))
  })
  beforeEach(function () {
    reply = '100'
    requests = []
    rates = makeRatesCache()
  })

  /** Looks up a rate 20 times in a row, as 20 events would. */
  async function lookUp(date: Date): Promise<unknown[]> {
    const out: unknown[] = []
    for (let i = 0; i < 20; ++i) {
      out.push(await rates.getRate('BTC_iso:USD', date).catch(error => error))
    }
    return out
  }

  it('asks once for a rate', async function () {
    expect(await lookUp(NOW)).deep.equals(Array(20).fill(100))
    expect(requests).deep.equals(['BTC_iso:USD 2026-01-02T12:00:00.000Z'])
  })

  it('asks once for a missing rate', async function () {
    reply = null
    expect(await lookUp(NOW)).deep.equals(Array(20).fill(null))
    expect(requests.length).equals(1)
  })

  it('asks once for a rate that fails, and fails each time', async function () {
    reply = 'fails'
    const errors = await lookUp(NOW)
    expect(errors[0]).instanceOf(Error)
    expect(new Set(errors).size).equals(1)
    expect(requests.length).equals(1)
  })

  it('asks once for each time that fails', async function () {
    reply = 'fails'
    await lookUp(DAY_AGO)
    await lookUp(HOUR_AGO)
    expect(requests).deep.equals([
      'BTC_iso:USD 2026-01-01T12:00:00.000Z',
      'BTC_iso:USD 2026-01-02T11:00:00.000Z'
    ])
  })

  it('asks for another pair or time after a failure', async function () {
    reply = 'fails'
    await lookUp(NOW)
    reply = '100'
    expect(await rates.getRate('ETH_iso:USD', NOW)).equals(100)
    expect(await rates.getRate('BTC_iso:USD', NEXT_SLOT)).equals(100)
    expect(requests).deep.equals([
      'BTC_iso:USD 2026-01-02T12:00:00.000Z',
      'ETH_iso:USD 2026-01-02T12:00:00.000Z',
      'BTC_iso:USD 2026-01-02T12:05:00.000Z'
    ])
  })

  it('asks again once a failure is trimmed', async function () {
    reply = 'fails'
    await lookUp(NOW)
    rates.trimCache(NEXT_SLOT)
    reply = '100'
    expect(await rates.getRate('BTC_iso:USD', NOW)).equals(100)
    expect(requests.length).equals(2)
  })
})
