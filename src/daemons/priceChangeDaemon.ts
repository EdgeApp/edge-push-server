import { PushEventRow, streamEvents } from '../db/couchPushEvents'
import { formatPrice } from '../util/formatPrice'
import { logger } from '../util/logger'
import { DaemonTools, runDaemon } from './runDaemon'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

runDaemon(async tools => {
  const { connections, heartbeat } = tools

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
      let canRestart = price !== 0
      for (const mode of ['day', 'hour'] as const) {
        const hasNoStart = await checkPriceChange(
          tools,
          eventRow,
          now,
          price,
          mode
        ).catch(err => {
          logger.warn({ msg: `Failed ${mode} price check`, id, err })
          return false
        })
        if (!hasNoStart) canRestart = false
      }

      // No change can be measured from a price of zero, so once neither check
      // has another price to start from, both start again from this one:
      if (canRestart) {
        eventRow.event.triggered = now
        await eventRow.save()
      }
    } catch (err) {
      logger.warn({ msg: 'Failed event', id, err })
    }

    heartbeat(`row '${eventRow.id}'`)
  }
})

/**
 * Sends an alert if the price has changed enough.
 * Returns true if the check has no price to start from,
 * because it is off or because the earlier price was zero.
 */
async function checkPriceChange(
  tools: DaemonTools,
  eventRow: PushEventRow,
  now: Date,
  toPrice: number,
  mode: 'day' | 'hour'
): Promise<boolean> {
  const { sender } = tools
  const { event } = eventRow
  const { pushMessage, trigger, triggered } = event
  if (trigger.type !== 'price-change') return false
  const { currencyPair, directions = [], dailyChange, hourlyChange } = trigger

  // Figure out what we are checking:
  const msBack = mode === 'hour' ? HOUR : DAY
  const triggerPercent = mode === 'hour' ? hourlyChange : dailyChange
  if (triggerPercent == null) return true // This check is off

  // We either use the time gap, or we use the last trigger time,
  // whichever is later:
  let fromTime = new Date(now.valueOf() - msBack)
  if (triggered instanceof Date && triggered.valueOf() > fromTime.valueOf()) {
    fromTime = triggered
  }

  // Get the historical price:
  const fromPrice = await tools.rates.getRate(currencyPair, fromTime)
  if (fromPrice == null) return false
  if (fromPrice === 0) return true

  // Trigger if the change is bigger than our threshold:
  const change = 100 * ((toPrice - fromPrice) / fromPrice)
  if (!Number.isFinite(change)) return false // A rate was not a number
  if (Math.abs(change) < triggerPercent) return false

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
  return false
}
