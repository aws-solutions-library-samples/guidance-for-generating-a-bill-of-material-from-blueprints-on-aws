import { useCallback, useEffect, useRef, useState } from "react"
import { getJob, Job } from "@/services/blueprintApi"
import { useAuth } from "@/hooks/useAuth"

const DEFAULT_INTERVAL_MS = 5000

interface UseJobPollingOptions {
  /** Poll only while the progress view is on screen. */
  enabled?: boolean
  intervalMs?: number
}

interface UseJobPollingResult {
  job: Job | null
  error: string | null
  isPolling: boolean
  refresh: () => void
}

/**
 * Track a blueprint job by polling the REST API.
 *
 * This is how the UI reconnects to a run already in flight - the DynamoDB record
 * carries `status`, `currentStage` and `progress` even when this browser never
 * held (or has lost) the SSE stream. Polling stops as soon as the job reaches a
 * terminal status so a finished job costs no further requests.
 */
export function useJobPolling(
  jobId: string | null,
  { enabled = true, intervalMs = DEFAULT_INTERVAL_MS }: UseJobPollingOptions = {}
): UseJobPollingResult {
  const { token } = useAuth()
  const [job, setJob] = useState<Job | null>(null)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  const [tick, setTick] = useState(0)

  const refresh = useCallback(() => setTick((n) => n + 1), [])

  // Drop state from a previously tracked job so a stale record is never shown.
  useEffect(() => {
    setJob(null)
    setError(null)
  }, [jobId])

  const isTerminal = job?.status === "complete" || job?.status === "failed"
  const shouldPoll = Boolean(enabled && jobId && token) && !isTerminal

  useEffect(() => {
    if (!enabled || !jobId || !token) return

    let cancelled = false

    async function poll() {
      if (inFlight.current) return
      inFlight.current = true
      try {
        const next = await getJob(token as string, jobId as string)
        if (!cancelled) {
          setJob(next)
          setError(null)
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load job status")
        }
      } finally {
        inFlight.current = false
      }
    }

    poll()

    if (isTerminal) return () => {
      cancelled = true
    }

    const timer = setInterval(poll, intervalMs)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [enabled, jobId, token, intervalMs, isTerminal, tick])

  return { job, error, isPolling: shouldPoll, refresh }
}
