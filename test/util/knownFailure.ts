import { AssertionError } from 'chai'
import { it } from 'mocha'

/**
 * A test of the right behaviour that the server does not have yet.
 *
 * The setup must work, and returns the check that the issue is about. The test
 * passes while that check fails on an assertion, and fails as soon as the
 * check passes, so the fix has to turn it into a plain `it`.
 */
export function knownFailure(
  issueUrl: string,
  name: string,
  setup: () => Promise<() => void>
): void {
  it(`${name} (known failure: ${issueUrl})`, async function () {
    const check = await setup()
    try {
      check()
    } catch (error) {
      if (error instanceof AssertionError) return
      throw error
    }
    throw new Error('This works now, so replace knownFailure with it')
  })
}
