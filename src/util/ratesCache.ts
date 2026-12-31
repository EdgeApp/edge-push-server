import { asEither, asNull, asObject, asString } from 'cleaners'
import fetch from 'node-fetch'

import { syncedServices } from '../db/couchSettings'

export interface RatesCache {
  getRate: (currencyPair: string, date: Date) => Promise<number | null>
  trimCache: (before: Date) => void
}

const ROUNDING = 5 * 60 * 1000 // 5 minutes

export function makeRatesCache(): RatesCache {
  // Timestamp -> currency pair -> rate lookup
  const cache = new Map<number, Map<string, Promise<number | null>>>()

  return {
    async getRate(currencyPair: string, date: Date): Promise<number | null> {
      // Look up the date:
      const cacheKey = roundDate(date)
      let cacheRow = cache.get(cacheKey)
      if (cacheRow == null) {
        cacheRow = new Map()
        cache.set(cacheKey, cacheRow)
      }

      // Look up the rate:
      let rate = cacheRow.get(currencyPair)
      if (rate === undefined) {
        // Keeps a failure too, so events that share it don't ask again:
        rate = getFromServer(currencyPair, new Date(cacheKey))
        cacheRow.set(currencyPair, rate)
      }
      return await rate
    },

    trimCache(before: Date): void {
      // Store old keys in an array to avoid deleting while iterating:
      const toDelete: number[] = []

      const beforeKey = roundDate(before)
      cache.forEach((_, key) => {
        if (key < beforeKey) toDelete.push(key)
      })
      for (const key of toDelete) cache.delete(key)
    }
  }
}

async function getFromServer(
  currencyPair: string,
  date: Date
): Promise<number | null> {
  const { ratesServer } = syncedServices.doc
  const response = await fetch(
    `${ratesServer}/v2/exchangeRate?currency_pair=${currencyPair}&date=${date.toISOString()}`
  )
  const json = await response.json()
  const { exchangeRate } = asRateReply(json)

  if (exchangeRate == null) return null
  return Number(exchangeRate)
}

/**
 * Turns a date into a cache key, using rounding.
 */
function roundDate(date: Date): number {
  return ROUNDING * Math.floor(date.valueOf() / ROUNDING)
}

const asRateReply = asObject({
  currency_pair: asString,
  date: asString,
  exchangeRate: asEither(asString, asNull)
})
