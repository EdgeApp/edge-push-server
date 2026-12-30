import { PriceChangeTrigger, PushMessage } from '../types/pushTypes'

/**
 * The app writes the text for its own events, since it knows the user's
 * language. This is untrusted input, so we only send text that the app is
 * known to use.
 *
 * These lists cover every app release so far. If the app adds or rewords
 * a message, or gains a translation, add the new text here first.
 * The text lives in edge-react-gui, under `src/locales/strings`.
 */
interface MessageText {
  titles: string[]
  bodies: string[]
}

// `action_queue_push_notification_*`:
const actionText: MessageText = {
  titles: [
    'Action Complete',
    'Azione completata',
    'Acción completada',
    'アクション完了',
    'Ação concluída'
  ],
  bodies: [
    'Edge has completed processing your loan operation.',
    'Edge has finished working on your behalf.',
    "Edge ha completato l'elaborazione della tua operazione di prestito.",
    'Edge ha terminato di lavorare per tuo conto.',
    'Edge ha completado el procesamiento de su operación de préstamo.',
    'Edgeはローン操作の処理を完了しました。',
    'A Edge concluiu o processamento da sua operação de empréstimo.'
  ]
}

// `loan_notification_ltv_threshold_alert_*`:
const loanText: MessageText = {
  titles: [
    'Loan Liquidation Alert!',
    'Avviso Liquidazione Prestito!',
    'ローン清算アラート！',
    'Alerta de Liquidação de Empréstimo!',
    '¡Alerta de liquidación de préstamo!'
  ],
  bodies: [
    'You loan is coming close to liquidation and requires your immediate attention!',
    'Il prestito sta arrivando vicino alla liquidazione e richiede la tua attenzione immediata!',
    'ローンは清算に近づいています、すぐに注意が必要です！',
    'O seu empréstimo está perto da liquidação e requer a sua atenção imediata!',
    '¡Tu préstamo está cerca de la liquidación y requiere tu atención inmediata!'
  ]
}

// `price_alert`:
const priceTitles = [
  'Price Alert',
  'Avviso sul prezzo',
  '価格アラート',
  'Alerta de preço',
  'Alerta de precio'
]

// `notification_*_price_change_*`, in the order the app sends them.
// The values are 1: emoji, 2: name, 3: currency code, 4: change, 5: price.
const priceDirections = [
  // Hour up:
  [
    '%1$s %2$s (%3$s) is up %4$s to %5$s in the last hour.',
    "%1$s %2$s (%3$s) è salito del %4$s a %5$s nell'ultima ora.",
    '過去1時間で%1$s %2$s (%3$s)は%4$s上昇し、%5$sになりました。',
    '%1$s %2$s (%3$s) aumentou de %4$s para %5$s na última hora.',
    '%1$s %2$s (%3$s) ha subido %4$s hasta %5$s en la última hora.'
  ],
  // Hour down:
  [
    '%1$s %2$s (%3$s) is down %4$s to %5$s in the last hour.',
    "%1$s %2$s (%3$s) è sceso del %4$s a %5$s nell'ultima ora.",
    '過去1時間で%1$s %2$s (%3$s)は%4$s下落し、%5$sになりました。',
    '%1$s %2$s (%3$s) caiu %4$s para %5$s na última hora.',
    '%1$s %2$s (%3$s) ha bajado %4$s hasta %5$s en la última hora.'
  ],
  // Day up:
  [
    '%1$s %2$s (%3$s) is up %4$s to %5$s in the last 24 hours.',
    "%1$s %2$s (%3$s) è salito del %4$s a %5$s nell'ultima ora.",
    '過去24時間で%1$s %2$s (%3$s) は%4$s上昇し、%5$sになりました。',
    '過去24時間で%1$s %2$s (%3$s)は%5$sまで%4$s上昇しています。',
    '%1$s %2$s (%3$s) aumentou de %4$s para %5$s nas últimas 24 horas.',
    '%1$s %2$s (%3$s) ha subido %4$s hasta %5$s en las últimas 24 horas.'
  ],
  // Day down:
  [
    '%1$s %2$s (%3$s) is down %4$s to %5$s in the last 24 hours.',
    "%1$s %2$s (%3$s) è sceso del %4$s a %5$s nell'ultima ora.",
    '過去24時間で%1$s %2$s (%3$s)は%4$s下落し、%5$sになりました。',
    '%1$s %2$s (%3$s) caiu %4$s para %5$s nas útimas 24 horas.',
    '%1$s %2$s (%3$s) ha bajado %4$s a %5$s en las últimas 24 horas.'
  ]
]

// What each value may contain. The coin name is the only part a caller can
// really choose, so it is short, with no room for phone numbers or links:
const valuePatterns: { [value: string]: string } = {
  '%1$s': '(?:\u{1f4c8}|\u{1f4c9})',
  '%2$s': '(?!.*\\d{4})[\\p{L}\\d][\\p{L}\\d .-]{0,23}',
  '%3$s': '[A-Za-z\\d.]{1,10}',
  '%4$s': '[+-]?#change#%{1,2}',
  '%5$s': '[^\\d#:]{0,5}#to_price#' // Such as `S/.` or `د. م.`
}

const directionPatterns = priceDirections.map(texts =>
  texts.map(text => {
    const pattern = text
      .split(/(%\d\$s)/)
      .map(part => valuePatterns[part] ?? escapeRegExp(part))
      .join('')
    return new RegExp(`^${pattern}$`, 'u')
  })
)

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * True if the app uses this exact text for one of its one-time events.
 */
export function isKnownEventText(message: PushMessage): boolean {
  const { title, body } = message
  return [actionText, loanText].some(
    ({ titles, bodies }) =>
      title != null &&
      body != null &&
      titles.includes(title) &&
      bodies.includes(body)
  )
}

/**
 * Picks the text for a price-change event, before the numbers are filled in.
 * Anything we don't recognize becomes plain English, so the user still gets
 * the alert they asked for.
 */
export function getPriceChangeText(
  trigger: PriceChangeTrigger,
  title: string | undefined,
  direction: { mode: 'day' | 'hour'; up: boolean }
): { title: string; body: string; known: boolean } {
  const { currencyPair, directions = [] } = trigger
  const { mode, up } = direction
  const index = (mode === 'hour' ? 0 : 2) + (up ? 0 : 1)

  const text = directions[index]
  const knownTitle = title != null && priceTitles.includes(title)
  const knownBody =
    text != null && directionPatterns[index].some(pattern => pattern.test(text))

  return {
    title: knownTitle ? title : priceTitles[0],
    body: knownBody ? text : makePlainDirection(currencyPair, mode, up),
    known: knownTitle && knownBody
  }
}

function makePlainDirection(
  currencyPair: string,
  mode: 'day' | 'hour',
  up: boolean
): string {
  // Only use the pair if it looks like `BTC_iso:USD`:
  const match = currencyPair.match(/^([A-Za-z\d.]{1,10})_iso:([A-Z]{3})$/)
  const code = match?.[1] ?? 'The price'
  const fiat = match?.[2]
  const change = up ? 'up +#change#%' : 'down #change#%'
  const price = fiat == null ? '#to_price#' : `#to_price# ${fiat}`
  const time = mode === 'hour' ? 'hour' : '24 hours'
  return `${code} is ${change} to ${price} in the last ${time}.`
}
