/**
 * Minimal client for the Monid REST API (https://monid.ai/docs/api/overview.md).
 *
 * One call: run an endpoint and return its output. Sync providers answer in the
 * POST response; async providers answer 202 and are polled until terminal.
 */

const BASE_URL = 'https://api.monid.ai'
const PENDING = new Set(['READY', 'RUNNING', 'STOPPING'])

export type MonidInput = {
  readonly body?: Record<string, unknown>
  readonly queryParams?: Record<string, unknown>
  readonly pathParams?: Record<string, unknown>
}

export type MonidErrorCode =
  | 'auth' // key missing, invalid or revoked
  | 'wallet' // not enough balance, or a workspace control blocked the run
  | 'edge' // Monid's network refused the request before it reached the API
  | 'provider' // the data provider refused or failed the request
  | 'timeout' // the run did not finish in time
  | 'monid' // anything else Monid reported

export class MonidError extends Error {
  constructor(
    message: string,
    readonly code: MonidErrorCode,
  ) {
    super(message)
    this.name = 'MonidError'
  }
}

export interface Monid {
  /** Run one endpoint and return the provider's output. `maxCost` is in US dollars. */
  run(provider: string, endpoint: string, input: MonidInput, maxCost: number): Promise<unknown>
}

export type MonidOptions = {
  readonly fetch?: typeof fetch
  readonly pollMs?: number
  readonly timeoutMs?: number
  /** Waits before each retry of a request Monid's network refused. */
  readonly retryMs?: ReadonlyArray<number>
}

type RunBody = {
  runId?: string
  status?: string
  output?: unknown
  reason?: string
  providerResponse?: { httpStatus?: number; error?: unknown }
  // Error shape
  code?: number
  message?: string
  errorCode?: string
}

export function createMonid(apiKey: string, options: MonidOptions = {}): Monid {
  const doFetch = options.fetch ?? fetch
  const pollMs = options.pollMs ?? 2_000
  const timeoutMs = options.timeoutMs ?? 60_000
  const retryMs = options.retryMs ?? [800, 2_500]
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }

  const read = async (res: Response): Promise<RunBody> => {
    const raw = await res.text().catch(() => '')
    let body: RunBody | null = null
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) body = parsed as RunBody
    } catch {
      // Not JSON: handled below.
    }
    if (!body) {
      // Monid's API always answers with a JSON object. Anything else came from
      // the network in front of it (its CDN or firewall), not from the API, so
      // it says nothing about the key.
      const text = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
      // The CDN's request id is what Monid support needs to find the refusal in their logs.
      const ref = res.headers.get('x-amz-cf-id') ?? /Request ID:\s*([\w=-]+)/.exec(raw)?.[1]
      throw new MonidError(
        `Monid's network refused the request (HTTP ${res.status}${ref ? `, ref ${ref}` : ''})${text ? `: ${text}` : ''}`,
        'edge',
      )
    }
    // A run body carries `status`; its HTTP status mirrors the provider's, so
    // only bodies without one are Monid's own errors.
    if (typeof body.status === 'string') return body
    const detail = body.message ?? `HTTP ${res.status}`
    if (res.status === 401 || res.status === 403) throw new MonidError(`Monid rejected the API key: ${detail}`, 'auth')
    if (res.status === 402) throw new MonidError(`Monid wallet is out of funds: ${detail}`, 'wallet')
    throw new MonidError(`Monid error (${body.errorCode ?? res.status}): ${detail}`, 'monid')
  }

  /** One request. A refusal from Monid's network is retried: it is often brief. */
  const call = async (url: string, init: RequestInit): Promise<RunBody> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await read(await doFetch(url, init))
      } catch (error) {
        const wait = retryMs[attempt]
        if (!(error instanceof MonidError) || error.code !== 'edge' || wait === undefined) throw error
        await new Promise((resolve) => setTimeout(resolve, wait))
      }
    }
  }

  return {
    async run(provider, endpoint, input, maxCost) {
      let run = await call(`${BASE_URL}/v1/run`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ provider, endpoint, input, maxCost }),
      })

      const deadline = Date.now() + timeoutMs
      while (run.status && PENDING.has(run.status)) {
        if (!run.runId || Date.now() > deadline) {
          throw new MonidError(`${provider}${endpoint} did not finish in time`, 'timeout')
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs))
        run = await call(`${BASE_URL}/v1/runs/${run.runId}`, { headers })
      }

      if (run.status === 'BLOCKED') {
        throw new MonidError(`Monid blocked the run: ${run.reason ?? 'workspace control'}`, 'wallet')
      }
      if (run.status === 'TIMED_OUT') {
        throw new MonidError(`${provider}${endpoint} timed out`, 'timeout')
      }
      if (run.status !== 'COMPLETED') {
        throw new MonidError(`${provider}${endpoint} ended with status ${run.status}`, 'monid')
      }
      const httpStatus = run.providerResponse?.httpStatus
      if (httpStatus !== undefined && httpStatus >= 400) {
        const reason = JSON.stringify(run.providerResponse?.error ?? null).slice(0, 300)
        throw new MonidError(`${provider}${endpoint} answered ${httpStatus}: ${reason}`, 'provider')
      }
      return run.output ?? null
    },
  }
}
