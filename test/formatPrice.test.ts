import { expect } from 'chai'
import { describe, it } from 'mocha'

import { formatPrice } from '../src/util/formatPrice'

describe('formatPrice', function () {
  const cases: Array<[number, string]> = [
    [1234.5, '1234.50'],
    [1, '1.00'],
    [0.9996, '1.00'],
    [0.5, '0.500'],
    [0.09996, '0.100'],
    [0.0149, '0.0149'],
    [0.0042, '0.00420'],
    [0.00001234, '0.0000123'],
    [0.0000001234, '0.000000123'],
    [0, '0.00']
  ]
  for (const [price, text] of cases) {
    it(`shows ${price} as ${text}`, function () {
      expect(formatPrice(price)).equals(text)
    })
  }

  it('shows three digits for every power of ten below 1', function () {
    for (let zeros = 0; zeros < 12; ++zeros) {
      const price = Number(`1e-${zeros + 1}`)
      expect(formatPrice(price)).equals(`0.${'0'.repeat(zeros)}100`)
    }
  })
})
