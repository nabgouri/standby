import { describe, expect, test } from 'bun:test'
import { createMonid, MonidError } from '../src/monid'

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown }

/** A fetch that answers from a queue and records what it was asked. */
function fakeFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: Call[] = []
  const impl = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    })
    const next = responses.shift()
    if (!next) throw new Error('unexpected request')
    return new Response(JSON.stringify(next.body), { status: next.status })
  }
  return { fetch: impl as unknown as typeof fetch, calls }
}

const run = (monid: ReturnType<typeof createMonid>) =>
  monid.run('jinko', '/flights/destinations', { body: { origins: ['NYC'], trip_type: 'roundtrip' } }, 0.01)

const failure = (promise: Promise<unknown>): Promise<MonidError> =>
  promise.then(
    () => {
      throw new Error('expected the run to fail')
    },
    (error: unknown) => error as MonidError,
  )

describe('createMonid', () => {
  test('posts the run with the key and cost cap, and returns the output', async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { runId: 'r1', status: 'COMPLETED', output: { destinations: [] }, providerResponse: { httpStatus: 200 } } },
    ])
    expect(await run(createMonid('monid_test_key', { fetch }))).toEqual({ destinations: [] })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      url: 'https://api.monid.ai/v1/run',
      method: 'POST',
      body: {
        provider: 'jinko',
        endpoint: '/flights/destinations',
        input: { body: { origins: ['NYC'], trip_type: 'roundtrip' } },
        maxCost: 0.01,
      },
    })
    expect(calls[0]!.headers.authorization).toBe('Bearer monid_test_key')
  })

  test('polls an async run until it completes', async () => {
    const { fetch, calls } = fakeFetch([
      { status: 202, body: { runId: 'r2', status: 'READY' } },
      { status: 200, body: { runId: 'r2', status: 'RUNNING' } },
      { status: 200, body: { runId: 'r2', status: 'COMPLETED', output: { ok: true } } },
    ])
    expect(await run(createMonid('k', { fetch, pollMs: 1 }))).toEqual({ ok: true })
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://api.monid.ai/v1/run',
      'GET https://api.monid.ai/v1/runs/r2',
      'GET https://api.monid.ai/v1/runs/r2',
    ])
  })

  test('gives up when a run never finishes', async () => {
    const { fetch } = fakeFetch([
      { status: 202, body: { runId: 'r3', status: 'READY' } },
      { status: 200, body: { runId: 'r3', status: 'RUNNING' } },
      { status: 200, body: { runId: 'r3', status: 'RUNNING' } },
    ])
    const error = await failure(run(createMonid('k', { fetch, pollMs: 5, timeoutMs: 1 })))
    expect(error).toBeInstanceOf(MonidError)
    expect(error.code).toBe('timeout')
  })

  test.each([
    [401, { code: 401, message: 'Invalid API key', errorCode: 'UNAUTHENTICATED' }, 'auth'],
    [402, { code: 402, message: 'Insufficient funds', errorCode: 'WALLET_INSUFFICIENT_FUNDS' }, 'wallet'],
    [400, { code: 400, message: 'Estimate above maxCost', errorCode: 'MAX_COST_EXCEEDED' }, 'monid'],
    [200, { runId: 'r', status: 'BLOCKED', reason: 'wallet balance too low' }, 'wallet'],
    [408, { runId: 'r', status: 'TIMED_OUT' }, 'timeout'],
    [200, { runId: 'r', status: 'FAILED' }, 'monid'],
    [404, { runId: 'r', status: 'COMPLETED', output: null, providerResponse: { httpStatus: 404, error: { message: 'No match' } } }, 'provider'],
  ])('HTTP %i %o is a %s error', async (status, body, code) => {
    const { fetch } = fakeFetch([{ status, body }])
    const error = await failure(run(createMonid('k', { fetch })))
    expect(error).toBeInstanceOf(MonidError)
    expect(error.code as string).toBe(code)
  })

  test('retries when Monid\'s network refuses the request, then succeeds', async () => {
    const { fetch, calls } = fakeFetch([
      { status: 403, body: '<HTML><TITLE>ERROR: The request could not be satisfied</TITLE></HTML>' },
      { status: 200, body: { runId: 'r1', status: 'COMPLETED', output: { ok: true }, providerResponse: { httpStatus: 200 } } },
    ])
    expect(await run(createMonid('monid_test_key', { fetch, retryMs: [1] }))).toEqual({ ok: true })
    expect(calls).toHaveLength(2)
  })

  test('reports a network refusal as such, not as a bad key', async () => {
    const page = '<HTML><TITLE>ERROR: The request could not be satisfied</TITLE></HTML>'
    const { fetch, calls } = fakeFetch([
      { status: 403, body: page },
      { status: 403, body: page },
    ])
    const error = await failure(run(createMonid('monid_test_key', { fetch, retryMs: [1] })))
    expect(error.code).toBe('edge')
    expect(error.message).toContain('HTTP 403')
    expect(error.message).toContain('The request could not be satisfied')
    expect(error.message).not.toContain('API key')
    expect(calls).toHaveLength(2)
  })

  test('still reports a real key rejection without retrying', async () => {
    const { fetch, calls } = fakeFetch([{ status: 401, body: { code: 401, message: 'Invalid API key format' } }])
    const error = await failure(run(createMonid('bad', { fetch, retryMs: [1] })))
    expect(error.code).toBe('auth')
    expect(calls).toHaveLength(1)
  })
})
