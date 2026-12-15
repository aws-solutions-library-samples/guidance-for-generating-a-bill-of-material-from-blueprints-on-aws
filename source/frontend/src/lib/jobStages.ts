/**
 * Single source of truth for blueprint pipeline stages and progress derivation.
 *
 * The pipeline (source/patterns/blueprint-analyzer/blueprint_analyzer/pipeline.py)
 * runs 6 required stages plus 2 conditional ones (remediation + re-audit) that only
 * run when the audit finds critical or major issues.
 *
 * Progress can arrive from two places and this module merges both:
 *   - live SSE events from the AgentCore runtime stream (`stage_start`/`stage_done`)
 *   - the DynamoDB job record polled from the REST API (`currentStage`/`progress`),
 *     which is the only source available when reconnecting to a job already in flight.
 */

import type { Job } from "@/services/blueprintApi"

export type JobStatus = "processing" | "complete" | "failed"

export type StageState = "pending" | "active" | "complete" | "skipped" | "failed"

export interface StageDefinition {
  number: number
  name: string
  /** Conditional stage - only runs when the audit finds issues. */
  optional: boolean
}

export interface ProgressEvent {
  type: string
  stage?: string
  stage_number?: number
  total_stages?: number
  message?: string
  elapsed_seconds?: number
  job_id?: string
  error?: string
}

export const PIPELINE_STAGES: StageDefinition[] = [
  { number: 1, name: "Splitting PDF", optional: false },
  { number: 2, name: "Analyzing pages (vision)", optional: false },
  { number: 3, name: "Extracting materials", optional: false },
  { number: 4, name: "Consolidating material estimate", optional: false },
  { number: 5, name: "Generating project summary", optional: false },
  { number: 6, name: "Running audit", optional: false },
  { number: 7, name: "Remediating summary", optional: true },
  { number: 8, name: "Re-auditing", optional: true },
]

/** Total stages the pipeline can run. */
export const TOTAL_STAGES = PIPELINE_STAGES.length

/** Stages that always run - used as the progress denominator until stage 7 starts. */
export const REQUIRED_STAGES = PIPELINE_STAGES.filter((s) => !s.optional).length

/** A processing job with no status update for this long is treated as stalled. */
export const STALL_THRESHOLD_MS = 10 * 60 * 1000

/**
 * Event types that report actual pipeline progress.
 *
 * The runtime answers an analysis request with a single `accepted` event and then
 * runs the pipeline detached, so that acknowledgement is not a live stream: it
 * carries no stage, and counting it as one would both pin the status message to
 * "started" and suppress stall detection for the rest of the run.
 */
const LIVE_PROGRESS_TYPES = new Set([
  "progress",
  "stage_start",
  "stage_done",
  "complete",
  "error",
])

/** True when an event reports progress rather than merely acknowledging the request. */
export function isLiveProgressEvent(event: ProgressEvent): boolean {
  return LIVE_PROGRESS_TYPES.has(event.type)
}

/** Parse a DynamoDB `currentStage` value such as "stage_3" into a stage number. */
export function parseStageKey(stage?: string | null): number {
  if (!stage) return 0
  const match = /(\d+)/.exec(stage)
  if (!match) return 0
  const num = Number.parseInt(match[1], 10)
  return Number.isFinite(num) && num >= 1 && num <= TOTAL_STAGES ? num : 0
}

/** Human-readable name for a stage number, e.g. 3 -> "Extracting materials". */
export function stageName(stageNumber: number): string {
  return PIPELINE_STAGES.find((s) => s.number === stageNumber)?.name || ""
}

/** Short label for list views, e.g. "Stage 3 of 8 - Extracting materials". */
export function stageLabel(stage?: string | null): string {
  const num = parseStageKey(stage)
  if (!num) return ""
  const name = stageName(num)
  return name
    ? `Stage ${num} of ${TOTAL_STAGES} - ${name}`
    : `Stage ${num} of ${TOTAL_STAGES}`
}

/**
 * True when a processing job has not reported progress recently.
 *
 * The runtime has no way to mark a job failed if the container dies mid-run, so a
 * record can sit at "processing" forever. Treat silence as a stall in the UI.
 */
export function isJobStalled(job: Job, now: number = Date.now()): boolean {
  if (job.status !== "processing") return false
  const last = job.updatedAt ?? job.createdAt
  if (typeof last !== "number") return false
  return now - last * 1000 > STALL_THRESHOLD_MS
}

export interface DerivedStage extends StageDefinition {
  state: StageState
  elapsedSeconds?: number
}

export interface DerivedProgress {
  status: JobStatus
  stages: DerivedStage[]
  /** Stage currently running, or 0 if none. */
  activeStage: number
  /** Highest stage started or finished. */
  reachedStage: number
  percent: number
  message: string
  error?: string
  /** True when a processing job has not reported progress for STALL_THRESHOLD_MS. */
  isStalled: boolean
  /** Epoch seconds of the last known progress update. */
  lastUpdatedAt?: number
  /** True when at least one live stream event has been seen. */
  hasLiveStream: boolean
}

export interface DeriveJobProgressInput {
  /** Live SSE events for this job, if the browser is streaming it. */
  events?: ProgressEvent[]
  /** Polled job record, the only source when reconnecting to a running job. */
  job?: Job | null
  /** Injectable clock, for tests. */
  now?: number
}

/**
 * Merge live stream events and the polled job record into one progress view.
 *
 * Rules:
 *   - a `stage_done` event marks that stage complete (with its elapsed time)
 *   - a polled `currentStage` of N implies stages 1..N-1 finished and N is running
 *   - the higher of the two sources wins, so a reconnect never moves progress backwards
 *   - optional stages never reached by a completed job are reported as "skipped"
 */
export function deriveJobProgress({
  events = [],
  job = null,
  now = Date.now(),
}: DeriveJobProgressInput): DerivedProgress {
  const elapsedByStage = new Map<number, number | undefined>()
  let startedStage = 0

  for (const event of events) {
    const stageNumber = event.stage_number
    if (event.type === "stage_start" && stageNumber) {
      startedStage = Math.max(startedStage, stageNumber)
    }
    if (event.type === "stage_done" && stageNumber) {
      elapsedByStage.set(stageNumber, event.elapsed_seconds)
      startedStage = Math.max(startedStage, stageNumber)
    }
  }

  const polledStage = parseStageKey(job?.currentStage)
  const reachedStage = Math.max(startedStage, polledStage)

  const completeEvent = events.find((e) => e.type === "complete")
  const errorEvent = [...events].reverse().find((e) => e.type === "error")

  let status: JobStatus = "processing"
  if (completeEvent) {
    status = "complete"
  } else if (errorEvent) {
    status = "failed"
  } else if (job?.status) {
    status = job.status
  }

  const completed = new Set<number>(elapsedByStage.keys())
  // A polled currentStage of N means every earlier stage already finished.
  for (let i = 1; i < polledStage; i++) completed.add(i)
  if (status === "complete") {
    for (let i = 1; i <= reachedStage; i++) completed.add(i)
  }

  const activeStage =
    status === "processing" && reachedStage > 0 && !completed.has(reachedStage)
      ? reachedStage
      : 0
  const failedStage =
    status === "failed" && reachedStage > 0 && !completed.has(reachedStage)
      ? reachedStage
      : 0

  const stages: DerivedStage[] = PIPELINE_STAGES.map((stage) => {
    let state: StageState = "pending"
    if (completed.has(stage.number)) {
      state = "complete"
    } else if (stage.number === activeStage) {
      state = "active"
    } else if (stage.number === failedStage) {
      state = "failed"
    } else if (status === "complete" && stage.optional) {
      state = "skipped"
    }
    return { ...stage, state, elapsedSeconds: elapsedByStage.get(stage.number) }
  })

  // Remediation only runs when the audit finds issues, so the denominator is the
  // 6 required stages until stage 7 actually starts.
  const expectedStages = reachedStage >= 7 ? TOTAL_STAGES : REQUIRED_STAGES
  let percent: number
  if (status === "complete") {
    percent = 100
  } else {
    const credit = completed.size + (activeStage || failedStage ? 0.5 : 0)
    percent = Math.max(0, Math.min(99, Math.round((credit / expectedStages) * 100)))
  }

  const lastEventMessage = [...events]
    .reverse()
    .find((e) => isLiveProgressEvent(e) && e.message)?.message
  let message: string
  if (status === "complete") {
    message = lastEventMessage || "Analysis complete"
  } else if (status === "failed") {
    message = errorEvent?.error || errorEvent?.message || job?.error || "Analysis failed"
  } else {
    message =
      lastEventMessage ||
      job?.progress ||
      (reachedStage ? stageName(reachedStage) : "Waiting for the pipeline to start...")
  }

  const lastUpdatedAt = job?.updatedAt ?? job?.createdAt
  const hasLiveStream = events.some(isLiveProgressEvent)
  const isStalled =
    status === "processing" &&
    !hasLiveStream &&
    typeof lastUpdatedAt === "number" &&
    now - lastUpdatedAt * 1000 > STALL_THRESHOLD_MS

  return {
    status,
    stages,
    activeStage,
    reachedStage,
    percent,
    message,
    error: status === "failed" ? errorEvent?.error || job?.error : undefined,
    isStalled,
    lastUpdatedAt,
    hasLiveStream,
  }
}

/** Extract the pipeline-assigned job id from the stream as soon as it is known. */
export function jobIdFromEvents(events: ProgressEvent[]): string | null {
  for (const event of events) {
    if (event.job_id) return event.job_id
  }
  return null
}
