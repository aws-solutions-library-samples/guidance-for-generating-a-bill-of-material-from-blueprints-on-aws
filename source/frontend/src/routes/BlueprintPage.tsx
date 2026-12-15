import { useState, useCallback, useEffect, useMemo } from "react"
import { Button } from "@/components/ui/button"
import { useAuth } from "@/hooks/useAuth"
import { useAuth as useOidcAuth } from "react-oidc-context"
import PdfUpload from "@/components/blueprint/PdfUpload"
import JobList from "@/components/blueprint/JobList"
import JobProgress from "@/components/blueprint/JobProgress"
import ResultsViewer from "@/components/blueprint/ResultsViewer"
import { Job } from "@/services/blueprintApi"
import { useJobPolling } from "@/hooks/useJobPolling"
import { deriveJobProgress } from "@/lib/jobStages"
import {
  invokeBlueprintAnalysis,
  BlueprintProgressEvent,
} from "@/services/blueprintRuntime"
import { ArrowLeft, LogOut, GitBranch } from "lucide-react"
import { useNavigate } from "react-router-dom"

type View = "dashboard" | "progress" | "results"

interface RuntimeConfig {
  agentRuntimeArn: string
  awsRegion: string
}

/** The SSE stream this browser owns, if any. */
interface StreamState {
  /** Job id assigned by the pipeline, known from the first event onwards. */
  jobId: string | null
  events: BlueprintProgressEvent[]
  /** Set when the stream dropped while the run was still in flight. */
  interrupted: boolean
}

const EMPTY_STREAM: StreamState = { jobId: null, events: [], interrupted: false }

export default function BlueprintPage() {
  const { isAuthenticated, signIn, signOut, user } = useAuth()
  const oidcAuth = useOidcAuth()
  const navigate = useNavigate()
  const [view, setView] = useState<View>("dashboard")
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null)
  /** Job the progress view is tracking - may be the streamed run or a reconnect. */
  const [trackedJobId, setTrackedJobId] = useState<string | null>(null)
  const [stream, setStream] = useState<StreamState>(EMPTY_STREAM)
  const [refreshTrigger, setRefreshTrigger] = useState(0)
  const [config, setConfig] = useState<RuntimeConfig | null>(null)

  useEffect(() => {
    fetch("/aws-exports.json")
      .then((res) => res.json())
      .then((data) => {
        setConfig({
          agentRuntimeArn: data.agentRuntimeArn,
          awsRegion: data.awsRegion || "us-east-1",
        })
      })
      .catch(console.error)
  }, [])

  // Poll the job record whenever the progress view is open. This is what lets the
  // UI attach to a run already in flight (page reload, other tab, dropped stream).
  const {
    job: polledJob,
    error: pollError,
    isPolling,
    refresh,
  } = useJobPolling(trackedJobId, { enabled: view === "progress" })

  // Only show live events when the tracked job is the one this browser streams.
  const liveEvents = useMemo(() => {
    if (stream.jobId === null) return trackedJobId === null ? stream.events : []
    return trackedJobId === stream.jobId ? stream.events : []
  }, [stream, trackedJobId])

  const progress = useMemo(
    () => deriveJobProgress({ events: liveEvents, job: polledJob }),
    [liveEvents, polledJob]
  )

  const resolvedJobId = trackedJobId || stream.jobId

  const handleUploadComplete = useCallback(
    async (pdfKey: string, _filename: string) => {
      if (!config) return

      const accessToken = oidcAuth?.user?.access_token
      if (!accessToken) {
        setStream({
          jobId: null,
          events: [{ type: "error", message: "Not authenticated" }],
          interrupted: false,
        })
        setTrackedJobId(null)
        setView("progress")
        return
      }

      setStream(EMPTY_STREAM)
      setTrackedJobId(null)
      setView("progress")

      try {
        await invokeBlueprintAnalysis(
          pdfKey,
          config.agentRuntimeArn,
          config.awsRegion,
          accessToken,
          (event) => {
            setStream((prev) => ({
              jobId: prev.jobId || event.job_id || null,
              events: [...prev.events, event],
              interrupted: false,
            }))

            // The pipeline reports its job id on the very first event, so the
            // progress view can fall back to polling from here on.
            if (event.job_id) {
              setTrackedJobId((prev) => prev || event.job_id || null)
            }

            if (event.type === "complete") {
              setRefreshTrigger((n) => n + 1)
            }
          }
        )
      } catch (err) {
        // If the run has a job id, it is still executing server-side - keep
        // tracking it by polling instead of declaring the whole job failed.
        setStream((prev) => {
          if (prev.jobId) {
            return { ...prev, interrupted: true }
          }
          return {
            ...prev,
            events: [
              ...prev.events,
              {
                type: "error" as const,
                message: err instanceof Error ? err.message : "Pipeline failed",
              },
            ],
          }
        })
        setRefreshTrigger((n) => n + 1)
      }
    },
    [config, oidcAuth]
  )

  const handleSelectJob = useCallback((job: Job) => {
    setSelectedJobId(job.jobId)
    setTrackedJobId(job.jobId)
    if (job.status === "complete") {
      setView("results")
    } else {
      setView("progress")
    }
  }, [])

  const handleViewResults = useCallback(() => {
    if (resolvedJobId) {
      setSelectedJobId(resolvedJobId)
      setView("results")
    }
  }, [resolvedJobId])

  const handleBack = useCallback(() => {
    setView("dashboard")
    setSelectedJobId(null)
    setTrackedJobId(null)
    setRefreshTrigger((n) => n + 1)
  }, [])

  if (!isAuthenticated) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen gap-4 bg-gray-50">
        <h1 className="text-3xl font-bold text-gray-900">Blueprint Analyzer</h1>
        <p className="text-gray-600">AI-powered construction blueprint analysis</p>
        <Button onClick={() => signIn()}>Sign In</Button>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="bg-white border-b px-6 py-3 flex items-center justify-between">
        <div className="flex items-center gap-4">
          {view !== "dashboard" && (
            <Button variant="ghost" size="sm" onClick={handleBack}>
              <ArrowLeft className="w-4 h-4 mr-1" />
              Back
            </Button>
          )}
          <h1 className="text-lg font-semibold text-gray-900">Blueprint Analyzer</h1>
        </div>
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => navigate("/architecture")}
            title="Architecture Walkthrough"
          >
            <GitBranch className="w-4 h-4 mr-1" />
            <span className="hidden sm:inline text-sm">How It Works</span>
          </Button>
          <span className="text-sm text-gray-500">
            {user?.profile?.email || "User"}
          </span>
          <Button variant="ghost" size="sm" onClick={() => signOut()}>
            <LogOut className="w-4 h-4" />
          </Button>
        </div>
      </header>

      <main className={`mx-auto py-8 px-4 ${view === "results" ? "max-w-7xl" : "max-w-4xl"}`}>
        {view === "dashboard" && (
          <div className="space-y-8">
            <PdfUpload onUploadComplete={handleUploadComplete} />
            <div>
              <h2 className="text-lg font-medium text-gray-900 mb-4">
                Previous Analyses
              </h2>
              <JobList
                onSelectJob={handleSelectJob}
                refreshTrigger={refreshTrigger}
              />
            </div>
          </div>
        )}

        {view === "progress" && (
          <div className="space-y-4">
            <JobProgress
              events={liveEvents}
              job={polledJob}
              isPolling={isPolling}
              streamInterrupted={stream.interrupted}
              pollError={pollError}
              onRetry={refresh}
            />
            {progress.status === "complete" && (
              <div className="text-center">
                <Button onClick={handleViewResults}>View Results</Button>
              </div>
            )}
          </div>
        )}

        {view === "results" && selectedJobId && (
          <ResultsViewer jobId={selectedJobId} />
        )}
      </main>
    </div>
  )
}
