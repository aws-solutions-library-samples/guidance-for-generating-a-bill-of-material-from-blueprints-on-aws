import type { ReactNode } from "react"
import { Progress } from "@/components/ui/progress"
import {
  AlertTriangle,
  CheckCircle2,
  Circle,
  Loader2,
  MinusCircle,
  RefreshCw,
  XCircle,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  deriveJobProgress,
  ProgressEvent,
  TOTAL_STAGES,
  type DerivedStage,
} from "@/lib/jobStages"
import type { Job } from "@/services/blueprintApi"

interface JobProgressProps {
  /** Live SSE events, when this browser is streaming the run. */
  events?: ProgressEvent[]
  /** Polled job record, used to reconnect to a run already in flight. */
  job?: Job | null
  /** True while the job record is being polled. */
  isPolling?: boolean
  /** Set when the SSE stream dropped but the run continues server-side. */
  streamInterrupted?: boolean
  /** Error from the status poll itself (not from the pipeline). */
  pollError?: string | null
  onRetry?: () => void
}

export default function JobProgress({
  events = [],
  job = null,
  isPolling = false,
  streamInterrupted = false,
  pollError = null,
  onRetry,
}: JobProgressProps) {
  const progress = deriveJobProgress({ events, job })
  const { status, stages, activeStage, percent, message } = progress

  return (
    <div className="w-full max-w-xl mx-auto space-y-6">
      <div className="space-y-2">
        <div className="flex items-center gap-3">
          {status === "processing" && (
            <Loader2 className="w-5 h-5 text-blue-500 animate-spin flex-shrink-0" />
          )}
          {status === "complete" && (
            <CheckCircle2 className="w-5 h-5 text-green-500 flex-shrink-0" />
          )}
          {status === "failed" && (
            <XCircle className="w-5 h-5 text-red-500 flex-shrink-0" />
          )}
          <span className="text-sm font-medium text-gray-700">{message}</span>
        </div>
        <div className="flex items-center justify-between text-xs text-gray-500 pl-8">
          <span>
            {status === "processing" && activeStage > 0
              ? `Stage ${activeStage} of ${TOTAL_STAGES}`
              : status === "complete"
                ? `Completed ${stages.filter((s) => s.state === "complete").length} of ${TOTAL_STAGES} stages`
                : ""}
          </span>
          <span>{percent}%</span>
        </div>
      </div>

      <Progress value={percent} className="w-full" />

      {streamInterrupted && status === "processing" && (
        <Notice tone="warning">
          Lost the live stream from the runtime. The analysis is still running - this
          view is now tracking it from the job record.
        </Notice>
      )}

      {progress.isStalled && (
        <Notice tone="warning">
          No progress update for over 10 minutes. The run may have stopped; check back
          later or start a new analysis.
        </Notice>
      )}

      {pollError && (
        <Notice tone="warning">
          <span className="flex items-center gap-2">
            Could not refresh job status: {pollError}
            {onRetry && (
              <Button variant="ghost" size="sm" onClick={onRetry}>
                <RefreshCw className="w-3 h-3 mr-1" />
                Retry
              </Button>
            )}
          </span>
        </Notice>
      )}

      {status === "failed" && progress.error && (
        <Notice tone="error">{progress.error}</Notice>
      )}

      <div className="space-y-2">
        {stages.map((stage) => (
          <StageRow key={stage.number} stage={stage} />
        ))}
      </div>

      {status === "processing" && !progress.hasLiveStream && isPolling && (
        <p className="text-xs text-gray-400 text-center">
          Reconnected to a run in progress - refreshing every few seconds.
        </p>
      )}
    </div>
  )
}

function StageRow({ stage }: { stage: DerivedStage }) {
  const toneClass =
    stage.state === "active"
      ? "bg-blue-50 text-blue-700 font-medium"
      : stage.state === "complete"
        ? "bg-green-50 text-green-700"
        : stage.state === "failed"
          ? "bg-red-50 text-red-700"
          : "text-gray-400"

  return (
    <div
      className={`flex items-center justify-between px-3 py-2 rounded text-sm ${toneClass}`}
    >
      <span className="flex items-center gap-2">
        <StageIcon state={stage.state} />
        <span>
          {stage.number}. {stage.name}
          {stage.optional && stage.state === "pending" && (
            <span className="text-xs text-gray-400"> (only if audit finds issues)</span>
          )}
        </span>
      </span>
      <span className="text-xs">
        {stage.state === "complete" &&
          typeof stage.elapsedSeconds === "number" &&
          `${stage.elapsedSeconds.toFixed(1)}s`}
        {stage.state === "skipped" && "skipped"}
      </span>
    </div>
  )
}

function StageIcon({ state }: { state: DerivedStage["state"] }) {
  switch (state) {
    case "complete":
      return <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
    case "active":
      return <Loader2 className="w-4 h-4 animate-spin flex-shrink-0" />
    case "failed":
      return <XCircle className="w-4 h-4 flex-shrink-0" />
    case "skipped":
      return <MinusCircle className="w-4 h-4 flex-shrink-0" />
    default:
      return <Circle className="w-4 h-4 flex-shrink-0" />
  }
}

function Notice({
  tone,
  children,
}: {
  tone: "warning" | "error"
  children: ReactNode
}) {
  const toneClass =
    tone === "error"
      ? "bg-red-50 text-red-700 border-red-200"
      : "bg-amber-50 text-amber-800 border-amber-200"

  return (
    <div
      className={`flex items-start gap-2 rounded border px-3 py-2 text-xs ${toneClass}`}
    >
      <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
      <div>{children}</div>
    </div>
  )
}
