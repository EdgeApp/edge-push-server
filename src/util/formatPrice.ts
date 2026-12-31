/** How many digits a price below 1 keeps, not counting leading zeros. */
const SMALL_PRICE_DIGITS = 3

/**
 * Formats a price for a message: two decimals from 1 up,
 * and enough decimals to read a smaller one.
 */
export function formatPrice(price: number): string {
  // Rounds first, so 0.9996 counts as 1.00:
  const [, exponent] = price.toExponential(SMALL_PRICE_DIGITS - 1).split('e')
  const decimals = SMALL_PRICE_DIGITS - 1 - Number(exponent)
  return price.toFixed(Math.min(100, Math.max(2, decimals)))
}
