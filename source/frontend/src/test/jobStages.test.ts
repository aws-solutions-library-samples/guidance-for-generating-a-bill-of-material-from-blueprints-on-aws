// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "vitest"
import {
  deriveJobProgress,
  isJobStalled,
  jobIdFromEvents,
  parseStageKey,
  stageLabel,
  PIPELINE_STAGES,
  TOTAL_STAGES,
  STALL_THRESHOLD_MS,
  type ProgressEvent,
} from "@/lib/jobStages"
import type { Job } from "@/services/blueprintApi"

const NOW = 1_700_000_000_000

function job(overrides: Partial<Job> = {}): Job {
  return {
    jobId: "job-1",
    userId: "user-1",
    pdfKey: "uploads/abc/blueprint.pdf",
    status: "processing",
    progress: "Starting",
    createdAt: Math.floor(NOW / 1000),
    updatedAt: Math.floor(NOW / 1000),
    ...overrides,
  }
}

function stageStart(n: number, message = `stage ${n}`): ProgressEvent {
  return { type: "stage_start", stage_number: n, total_stages: 8, message }
}

function stageDone(n: number, elapsed = 1.5): ProgressEvent {
  return {
    type: "stage_done",
    stage_number: n,
    total_stages: 8,
    message: `stage ${n} done`,
    elapsed_seconds: elapsed,
  }
}

describe("pipeline stage model", () => {
  it("covers all 8 pipeline stages with 2 conditional ones", () => {
    expect(TOTAL_STAGES).toBe(8)
    expect(PIPELINE_STAGES.filter((s) => s.optional).map((s) => s.number)).toEqual([7, 8])
  })

  it("parses DynamoDB stage keys", () => {
    expect(parseStageKey("stage_3")).toBe(3)
    expect(parseStageKey("stage_8")).toBe(8)
    expect(parseStageKey(undefined)).toBe(0)
    expect(parseStageKey("")).toBe(0)
    expect(parseStageKey("stage_99")).toBe(0)
  })

  it("labels a stage with its position and name", () => {
    expect(stageLabel("stage_3")).toBe("Stage 3 of 8 - Extracting materials")
    expect(stageLabel(undefined)).toBe("")
  })
})

describe("deriveJobProgress - live stream", () => {
  it("marks finished stages complete and the latest started stage active", () => {
    const events = [stageStart(1), stageDone(1, 2), stageStart(2)]
    const { stages, activeStage, status } = deriveJobProgress({ events, now: NOW })

    expect(status).toBe("processing")
    expect(activeStage).toBe(2)
    expect(stages[0].state).toBe("complete")
    expect(stages[0].elapsedSeconds).toBe(2)
    expect(stages[1].state).toBe("active")
    expect(stages[2].state).toBe("pending")
  })

  it("reports 100% and skips unreached optional stages when complete", () => {
    const events = [
      ...[1, 2, 3, 4, 5, 6].flatMap((n) => [stageStart(n), stageDone(n)]),
      { type: "complete", job_id: "job-1", message: "Done" },
    ]
    const { percent, status, stages } = deriveJobProgress({ events, now: NOW })

    expect(status).toBe("complete")
    expect(percent).toBe(100)
    expect(stages[6].state).toBe("skipped")
    expect(stages[7].state).toBe("skipped")
  })

  it("never exceeds 99% before the complete event, including stages 7 and 8", () => {
    const events = [
      ...[1, 2, 3, 4, 5, 6, 7].flatMap((n) => [stageStart(n), stageDone(n)]),
      stageStart(8),
    ]
    const { percent, activeStage } = deriveJobProgress({ events, now: NOW })

    expect(activeStage).toBe(8)
    expect(percent).toBeLessThanOrEqual(99)
    expect(percent).toBeGreaterThan(80)
  })

  it("marks the in-flight stage failed on an error event", () => {
    const events = [
      stageStart(1),
      stageDone(1),
      stageStart(2),
      { type: "error", error: "Vision model timed out" },
    ]
    const { status, stages, error } = deriveJobProgress({ events, now: NOW })

    expect(status).toBe("failed")
    expect(error).toBe("Vision model timed out")
    expect(stages[1].state).toBe("failed")
  })
})

describe("deriveJobProgress - reconnect by polling", () => {
  it("derives stage state from the job record alone", () => {
    const { status, activeStage, stages, message } = deriveJobProgress({
      job: job({ currentStage: "stage_3", progress: "Extracting materials" }),
      now: NOW,
    })

    expect(status).toBe("processing")
    expect(activeStage).toBe(3)
    expect(stages[0].state).toBe("complete")
    expect(stages[1].state).toBe("complete")
    expect(stages[2].state).toBe("active")
    expect(stages[3].state).toBe("pending")
    expect(message).toBe("Extracting materials")
  })

  it("does not move progress backwards when the poll lags the stream", () => {
    const { activeStage } = deriveJobProgress({
      events: [stageStart(1), stageDone(1), stageStart(2), stageDone(2), stageStart(5)],
      job: job({ currentStage: "stage_2" }),
      now: NOW,
    })

    expect(activeStage).toBe(5)
  })

  it("uses the polled terminal status when there is no live stream", () => {
    expect(
      deriveJobProgress({ job: job({ status: "complete", progress: "Done" }), now: NOW })
        .status
    ).toBe("complete")
    expect(
      deriveJobProgress({ job: job({ status: "failed", error: "boom" }), now: NOW })
    ).toMatchObject({ status: "failed", error: "boom" })
  })

  it("flags a processing job with no recent update as stalled", () => {
    const stale = job({
      currentStage: "stage_2",
      updatedAt: Math.floor((NOW - STALL_THRESHOLD_MS - 1000) / 1000),
    })

    expect(deriveJobProgress({ job: stale, now: NOW }).isStalled).toBe(true)
    expect(isJobStalled(stale, NOW)).toBe(true)
    expect(isJobStalled(job({ currentStage: "stage_2" }), NOW)).toBe(false)
    expect(isJobStalled(job({ status: "complete", updatedAt: 0 }), NOW)).toBe(false)
  })

  it("does not call a job stalled while the live stream is active", () => {
    const stale = job({
      updatedAt: Math.floor((NOW - STALL_THRESHOLD_MS - 1000) / 1000),
    })

    expect(
      deriveJobProgress({ events: [stageStart(2)], job: stale, now: NOW }).isStalled
    ).toBe(false)
  })

  it("starts with no progress and a waiting message", () => {
    const { percent, activeStage, message, hasLiveStream } = deriveJobProgress({
      now: NOW,
    })

    expect(percent).toBe(0)
    expect(activeStage).toBe(0)
    expect(hasLiveStream).toBe(false)
    expect(message).toContain("Waiting")
  })
})

describe("deriveJobProgress - detached runs", () => {
  const accepted: ProgressEvent = {
    type: "accepted",
    job_id: "job-1",
    message: "Analysis job job-1 started",
  }

  it("does not treat the acceptance acknowledgement as a live stream", () => {
    // The runtime answers with `accepted` and then runs detached, so this event
    // must not count as progress - otherwise stall detection is suppressed for
    // the rest of the run and a dead job looks healthy forever.
    const stale = job({
      currentStage: "stage_2",
      updatedAt: Math.floor((NOW - STALL_THRESHOLD_MS - 1000) / 1000),
    })
    const derived = deriveJobProgress({ events: [accepted], job: stale, now: NOW })

    expect(derived.hasLiveStream).toBe(false)
    expect(derived.isStalled).toBe(true)
  })

  it("shows polled progress rather than the acknowledgement message", () => {
    const running = job({ currentStage: "stage_3", progress: "Extracting materials" })
    const derived = deriveJobProgress({ events: [accepted], job: running, now: NOW })

    expect(derived.message).toBe("Extracting materials")
    expect(derived.activeStage).toBe(3)
    expect(derived.status).toBe("processing")
  })

  it("still reports the job id from the acknowledgement", () => {
    expect(jobIdFromEvents([accepted])).toBe("job-1")
  })
})

describe("jobIdFromEvents", () => {
  it("picks up the job id from the first event that carries one", () => {
    expect(
      jobIdFromEvents([
        { type: "progress", message: "no id yet" },
        { type: "progress", job_id: "job-42", message: "Starting analysis job" },
      ])
    ).toBe("job-42")
    expect(jobIdFromEvents([{ type: "progress" }])).toBeNull()
  })
})
