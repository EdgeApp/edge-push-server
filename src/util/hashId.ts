import { createHash } from 'crypto'

/**
 * Shortens a device or login id for logging, since full ids are private.
 * To find someone's log lines, hash the id you have and search for the result:
 *
 *   printf %s "$ID" | shasum -a 256 | cut -c1-12
 *
 * Login ids are in base64 for this.
 */
export function hashId(id: string): string {
  return '#' + createHash('sha256').update(id).digest('hex').slice(0, 12)
}

/**
 * Hashes the ids in a URL's query string. The v1 routes carry them there.
 */
export function hashUrlIds(url: string): string {
  return url.replace(
    /([?&](?:deviceId|userId)=)([^&#]*)/gi,
    (_, name: string, value: string) => name + hashId(decode(value))
  )
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}
