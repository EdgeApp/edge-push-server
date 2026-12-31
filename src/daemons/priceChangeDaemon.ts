import { PushEventRow, streamEvents } from '../db/couchPushEvents'
import { formatPrice } from '../util/formatPrice'
import { logger } from '../util/logger'
import { DaemonTools, runDaemon } from './runDaemon'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

runDaemon(async tools => {
  const { connections, heartbeat } = tools

  // Events can share a failed price lookup, so log each error's stack once:
  const loggedErrors = new WeakSet<Error>()
  function logFailure(msg: string, id: string, err: unknown): void {
    if (err instanceof Error) {
      if (loggedErrors.has(err)) {
        logger.warn({ msg, id, reason: String(err) })
        return
      }
      loggedErrors.add(err)
    }
    logger.warn({ msg, id, err })
  }

  for await (const eventRow of streamEvents(connections, 'price-change')) {
    const { trigger } = eventRow.event
    if (trigger.type !== 'price-change') continue
    const { currencyPair, dailyChange, hourlyChange } = trigger
    if (dailyChange == null && hourlyChange == null) continue // Both are off
    const now = new Date()
    const id = eventRow.event.created.toISOString()

    try {
      // Grab the price:
      const price = await tools.rates.getRate(currencyPair, now)
      if (price == null) continue

      // Check the triggers, so that one failing does not stop the other:
      for (const mode of ['day', 'hour'] as const) {
        await checkPriceChange(tools, eventRow, now, price, mode).catch(err => {
          logFailure(`Failed ${mode} price check`, id, err)
        })
      }
    } catch (err) {
      logFailure('Failed event', id, err)
    }

    heartbeat(`row '${eventRow.id}'`)
  }
})

async function checkPriceChange(
  tools: DaemonTools,
  eventRow: PushEventRow,
  now: Date,
  toPrice: number,
  mode: 'day' | 'hour'
): Promise<void> {
  const { sender } = tools
  const { event } = eventRow
  const { pushMessage, trigger, triggered } = event
  if (trigger.type !== 'price-change') return
  const { currencyPair, directions = [], dailyChange, hourlyChange } = trigger

  // Figure out what we are checking:
  const msBack = mode === 'hour' ? HOUR : DAY
  const triggerPercent = mode === 'hour' ? hourlyChange : dailyChange
  if (triggerPercent == null) return // This check is off

  // We either use the time gap, or we use the last trigger time,
  // whichever is later:
  let fromTime = new Date(now.valueOf() - msBack)
  if (triggered instanceof Date && triggered.valueOf() > fromTime.valueOf()) {
    fromTime = triggered
  }

  // Get the historical price:
  const fromPrice = await tools.rates.getRate(currencyPair, fromTime)
  if (fromPrice == null) return

  // After an alert for a fall to zero, no change can be measured from it,
  // so start again from the first price that is not zero:
  if (fromTime === triggered && fromPrice === 0 && toPrice !== 0) {
    event.triggered = now
    await eventRow.save()
    return
  }

  // Trigger if the change is bigger than our threshold:
  const change = 100 * ((toPrice - fromPrice) / fromPrice)
  if (!Number.isFinite(change)) return // The earlier price was zero
  if (Math.abs(change) < triggerPercent) return

  logger.info({ msg: 'Sending price change', currencyPair, change, event })

  // Figure out out direction string:
  const hourUp = directions[0] ?? 'up'
  const hourDown = directions[1] ?? 'down'
  const dayUp = directions[2] ?? hourUp
  const dayDown = directions[3] ?? hourDown
  const direction =
    mode === 'hour'
      ? change > 0
        ? hourUp
        : hourDown
      : change > 0
      ? dayUp
      : dayDown

  // Performs our string replacements:
  function fixMessage(message?: string): string | undefined {
    if (message == null) return
    return message
      .replace('#direction#', direction)
      .replace('#change#', change.toFixed(2))
      .replace('#to_price#', formatPrice(toPrice))
  }

  // Send the message:
  if (pushMessage != null) {
    const { body, data, title } = pushMessage
    await sender.sendToEvent(eventRow.event, {
      body: fixMessage(body),
      data,
      title: fixMessage(title),
      isMarketing: false,
      isPriceChange: true
    })
  }

  // Set this before saving. If the save fails after the daily alert, the hourly
  // check then compares the price with itself, and sends no second alert:
  event.triggered = now
  await eventRow.save()
}
