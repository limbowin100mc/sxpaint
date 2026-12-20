// Long-running AI work (exports today; renders, bakes and simulations later).
//
// A bridge request must be answered within 120 s, but an export can take longer.
// A job runs on its own: the request that starts it waits a while and answers
// with the result if the job finished, or with the job's id if it is still
// running. get_job reports progress and the result; cancel_job stops it.
//
// While a job runs it owns the document's timeline and layers, so other AI
// commands that would change or pose them are refused until it ends.

export type JobStatus = 'running' | 'done' | 'failed' | 'cancelled'

export interface JobContext {
  signal: AbortSignal
  /** Reports progress from 0 to 1, with an optional note such as "frame 40 of 120". */
  progress(done: number, note?: string): void
}

interface Job {
  id: string
  method: string
  status: JobStatus
  progress: number
  note?: string
  started: number
  finished?: number
  result?: unknown
  error?: string
  controller: AbortController
  /** Settles when the job ends, however it ends. */
  ended: Promise<void>
}

/** Jobs kept for get_job after they end. */
const KEEP = 20
/** The longest a request waits for a job before answering with its id; under the bridge's 120 s limit. */
export const MAX_WAIT_S = 100

const jobs = new Map<string, Job>()
let seq = 0

const isAbort = (err: unknown): boolean => err instanceof DOMException && err.name === 'AbortError'

/** Starts `run` as a job. Its errors are kept on the job, never thrown here. */
export function startJob(method: string, run: (ctx: JobContext) => Promise<unknown>): Job {
  const controller = new AbortController()
  const job: Job = {
    id: `job${++seq}`,
    method,
    status: 'running',
    progress: 0,
    started: Date.now(),
    controller,
    ended: Promise.resolve()
  }
  const ctx: JobContext = {
    signal: controller.signal,
    progress(done, note) {
      job.progress = Math.max(0, Math.min(1, done))
      job.note = note
    }
  }
  job.ended = run(ctx).then(
    (result) => {
      job.status = 'done'
      job.progress = 1
      job.result = result
    },
    (err: unknown) => {
      if (isAbort(err) || controller.signal.aborted) {
        job.status = 'cancelled'
      } else {
        job.status = 'failed'
        job.error = err instanceof Error ? err.message : String(err)
      }
    }
  ).finally(() => {
    job.finished = Date.now()
  })
  jobs.set(job.id, job)
  prune()
  return job
}

function prune(): void {
  const ended = [...jobs.values()].filter((j) => j.status !== 'running')
  for (const j of ended.slice(0, Math.max(0, jobs.size - KEEP))) jobs.delete(j.id)
}

/** The running job, if any. */
export function runningJob(): Job | null {
  for (const j of jobs.values()) if (j.status === 'running') return j
  return null
}

export function findJob(id: string): Job | null {
  return jobs.get(id) ?? null
}

/** The most recent job. */
export function latestJob(): Job | null {
  let last: Job | null = null
  for (const j of jobs.values()) last = j
  return last
}

/** Waits up to `seconds` for the job to end. */
export async function waitForJob(job: Job, seconds: number): Promise<void> {
  if (job.status !== 'running' || seconds <= 0) return
  let timer = 0
  await Promise.race([job.ended, new Promise<void>((done) => (timer = window.setTimeout(done, seconds * 1000)))])
  window.clearTimeout(timer)
}

export function cancelJob(job: Job): void {
  if (job.status === 'running') job.controller.abort()
}

/** What get_job and a still-running request answer. */
export function jobInfo(job: Job): Record<string, unknown> {
  const elapsed = ((job.finished ?? Date.now()) - job.started) / 1000
  return {
    job: job.id,
    method: job.method,
    status: job.status,
    progress: Math.round(job.progress * 1000) / 10,
    ...(job.note ? { note: job.note } : {}),
    seconds: Math.round(elapsed * 10) / 10,
    ...(job.status === 'done' ? { result: job.result } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(job.status === 'running'
      ? { next: `Still running. Call get_job { id: "${job.id}", wait_seconds: 60 } to wait for the result, or cancel_job { id: "${job.id}" } to stop it.` }
      : {})
  }
}

/** Throws if the job is cancelled; long loops call this between steps. */
export function checkCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
}
