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
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }

  const read = async (res: Response): Promise<RunBody> => {
    const body = (await res.json().catch(() => ({}))) as RunBody
    // A run body carries `status`; its HTTP status mirrors the provider's, so
    // only bodies without one are Monid's own errors.
    if (typeof body.status === 'string') return body
    const detail = body.message ?? `HTTP ${res.status}`
    if (res.status === 401 || res.status === 403) throw new MonidError(`Monid rejected the API key: ${detail}`, 'auth')
    if (res.status === 402) throw new MonidError(`Monid wallet is out of funds: ${detail}`, 'wallet')
    throw new MonidError(`Monid error (${body.errorCode ?? res.status}): ${detail}`, 'monid')
  }

  return {
    async run(provider, endpoint, input, maxCost) {
      let run = await read(
        await doFetch(`${BASE_URL}/v1/run`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ provider, endpoint, input, maxCost }),
        }),
      )

      const deadline = Date.now() + timeoutMs
      while (run.status && PENDING.has(run.status)) {
        if (!run.runId || Date.now() > deadline) {
          throw new MonidError(`${provider}${endpoint} did not finish in time`, 'timeout')
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs))
        run = await read(await doFetch(`${BASE_URL}/v1/runs/${run.runId}`, { headers }))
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
