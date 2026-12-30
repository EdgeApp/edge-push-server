import { expect } from 'chai'
import { describe, it } from 'mocha'

import { getPriceChangeText, isKnownEventText } from '../src/util/eventText'

const makeTrigger = (
  directions?: string[],
  currencyPair = 'BTC_iso:USD'
): any => ({ type: 'price-change', currencyPair, directions })

const hourUp = { mode: 'hour', up: true } as const
const plain = 'BTC is up +#change#% to #to_price# USD in the last hour.'

describe('event text', function () {
  it('knows the messages the app sends', function () {
    expect(
      isKnownEventText({
        title: 'Azione completata',
        body: "Edge ha completato l'elaborazione della tua operazione di prestito."
      })
    ).equals(true)

    // Some translations are partial:
    expect(
      isKnownEventText({
        title: 'アクション完了',
        body: 'Edge has finished working on your behalf.'
      })
    ).equals(true)
  })

  it('refuses other messages', function () {
    const title = 'Action Complete'
    for (const message of [
      {},
      { title },
      { title, body: 'Call +1-000-000' },
      { title: 'Security alert', body: 'Your account is locked' },
      {
        title,
        body: 'You loan is coming close to liquidation and requires your immediate attention!'
      }
    ]) {
      expect(isKnownEventText(message), JSON.stringify(message)).equals(false)
    }
  })

  it('keeps the price text the app sends', function () {
    const directions = [
      '📈 Bitcoin (BTC) is up +#change#% to $#to_price# in the last hour.',
      "📉 Bitcoin (BTC) è sceso del #change#% a €#to_price# nell'ultima ora.",
      '過去24時間で📈 Bitcoin (BTC) は+#change#%上昇し、¥#to_price#になりました。',
      '📉 Bitcoin (BTC) caiu #change#% para R$#to_price# nas útimas 24 horas.'
    ]
    const trigger = makeTrigger(directions)
    const modes = [
      hourUp,
      { mode: 'hour', up: false },
      { mode: 'day', up: true },
      { mode: 'day', up: false }
    ] as const
    modes.forEach((mode, i) => {
      expect(getPriceChangeText(trigger, '価格アラート', mode)).deep.equals({
        title: '価格アラート',
        body: directions[i],
        known: true
      })
    })
  })

  it('allows long names and currency symbols', function () {
    for (const [name, price] of [
      ['Botanix Bitcoin (BTC)', 'S/.#to_price#'],
      ['Bitcoin Testnet4 (TESTBTC)', 'د. م.#to_price#'],
      ['Cardano PreProd Testnet (ADA)', '#to_price#']
    ]) {
      const text = `📈 ${name} is up +#change#%% to ${price} in the last hour.`
      const trigger = makeTrigger([text])
      const { known } = getPriceChangeText(trigger, 'Price Alert', hourUp)
      expect(known, text).equals(true)
    }
  })

  it('replaces other price text', function () {
    for (const text of [
      'Your account is locked',
      '📈 Bitcoin (BTC) is up +#change#% to $#to_price# in the last hour. Call us',
      '📈 Call 1-800-555-0100 (BTC) is up +#change#% to $#to_price# in the last hour.',
      '📈 See evil.com/x (BTC) is up +#change#% to $#to_price# in the last hour.',
      '📈 Bitcoin (BTC)\nHi (BTC) is up +#change#% to $#to_price# in the last hour.',
      // The right text in the wrong place:
      '📉 Bitcoin (BTC) is down #change#% to $#to_price# in the last hour.'
    ]) {
      expect(
        getPriceChangeText(makeTrigger([text]), 'Price Alert', hourUp),
        text
      ).deep.equals({ title: 'Price Alert', body: plain, known: false })
    }

    // An unknown title doesn't affect good text:
    const good =
      '📈 Bitcoin (BTC) is up +#change#% to $#to_price# in the last hour.'
    expect(
      getPriceChangeText(makeTrigger([good]), 'Security alert', hourUp)
    ).deep.equals({ title: 'Price Alert', body: good, known: false })
  })

  it('handles missing text and odd currency pairs', function () {
    expect(getPriceChangeText(makeTrigger(), undefined, hourUp).body).equals(
      plain
    )
    expect(
      getPriceChangeText(
        makeTrigger(undefined, 'Call us now_iso:USD'),
        undefined,
        { mode: 'day', up: false }
      ).body
    ).equals('The price is down #change#% to #to_price# in the last 24 hours.')
  })
})
