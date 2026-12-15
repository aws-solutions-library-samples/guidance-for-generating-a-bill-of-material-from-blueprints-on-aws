"""Blueprint Analyzer agent pattern for FAST.

Accepts a PDF S3 key, runs the 6-stage analysis pipeline as a detached background
task, and stores progress and results in S3 + DynamoDB. The request returns as
soon as the job is registered; clients follow the run by polling the job record.
"""

import asyncio
import json
import logging
import os
import uuid

from bedrock_agentcore.runtime import BedrockAgentCoreApp, RequestContext
from utils.auth import extract_user_id_from_context

from blueprint_analyzer.pipeline import register_job, run_pipeline

logger = logging.getLogger(__name__)

app = BedrockAgentCoreApp()

BUCKET_NAME = os.environ.get("BLUEPRINT_BUCKET")
TABLE_NAME = os.environ.get("BLUEPRINT_TABLE")
REGION = os.environ.get("AWS_DEFAULT_REGION", "us-east-1")

# Maximum accepted lengths for untrusted request input, to guard against
# excessive token consumption and cost/DoS amplification from oversized payloads.
MAX_PROMPT_CHARS = 100_000
MAX_KEY_CHARS = 1024

# Strong references to detached pipeline runs. asyncio only holds a weak
# reference to a running task, so without this a run can be garbage-collected
# and cancelled part-way through.
_RUNNING_PIPELINES: set[asyncio.Task] = set()


async def _run_detached(pdf_key: str, job_id: str) -> None:
    """Drive a pipeline run to completion independently of the request.

    A full drawing set takes far longer than any client will hold a connection
    for, and the previous design ran the pipeline inside the streaming response:
    whenever the browser went away, the run died with it and the job record was
    left at "processing" forever.

    Registering the run as an AgentCore async task makes /ping report
    HealthyBusy, so the runtime keeps the session alive for the duration (up to
    the 8-hour async job ceiling) instead of recycling the container.
    """
    task_id = app.add_async_task("blueprint_pipeline", {"job_id": job_id})
    try:
        async for event in run_pipeline(
            pdf_key=pdf_key,
            bucket_name=BUCKET_NAME,
            table_name=TABLE_NAME,
            job_id=job_id,
            region=REGION,
        ):
            # Progress is persisted on the job record by the pipeline itself;
            # logging the stage events keeps the run traceable in CloudWatch now
            # that no client is consuming the stream.
            if event.get("type") in ("stage_start", "stage_done", "complete"):
                logger.info("Job %s: %s", job_id, event.get("message", event.get("type")))
    except Exception:
        # run_pipeline has already marked the job failed in DynamoDB; nothing is
        # listening to this task, so swallow rather than raise into the loop.
        logger.exception("Detached pipeline failed for job %s", job_id)
    finally:
        app.complete_async_task(task_id)


@app.entrypoint
async def invocations(payload, context: RequestContext):
    """Main entrypoint - called by AgentCore Runtime on each request.

    Payload fields:
      - mode: "analyze" (default) or "chat"
      - prompt: User message (PDF key for analyze, question for chat)
      - pdf_key: S3 key of the uploaded PDF (analyze mode)
      - job_id: Job ID for chat context (chat mode)
      - runtimeSessionId: Session identifier
    """
    mode = payload.get("mode", "analyze")

    if mode == "chat":
        job_id = payload.get("job_id")
        user_query = payload.get("prompt", "")
        if not job_id or not user_query:
            yield {"status": "error", "error": "Missing job_id or prompt for chat mode"}
            return
        if len(user_query) > MAX_PROMPT_CHARS:
            yield {"status": "error", "error": "Prompt exceeds the maximum allowed length"}
            return
        if not BUCKET_NAME:
            yield {"status": "error", "error": "Server misconfigured: BLUEPRINT_BUCKET required"}
            return

        from blueprint_analyzer.chat_agent import create_chat_agent

        try:
            agent = create_chat_agent(job_id, BUCKET_NAME, REGION)
            async for event in agent.stream_async(user_query):
                yield json.loads(json.dumps(dict(event), default=str))
        except Exception:
            logger.exception("Chat agent failed for job %s", job_id)
            yield {
                "status": "error",
                "error": "An internal error occurred while processing your request.",
            }
        return

    user_id = extract_user_id_from_context(context)
    pdf_key = payload.get("pdf_key") or payload.get("prompt", "")

    if not pdf_key:
        yield {"status": "error", "error": "Missing required field: pdf_key"}
        return
    if len(pdf_key) > MAX_KEY_CHARS:
        yield {"status": "error", "error": "pdf_key exceeds the maximum allowed length"}
        return

    if not BUCKET_NAME or not TABLE_NAME:
        yield {
            "status": "error",
            "error": "Server misconfigured: BLUEPRINT_BUCKET and BLUEPRINT_TABLE required",
        }
        return

    job_id = str(uuid.uuid4())

    # Create the record before responding so a client that starts polling on the
    # first event always finds the job.
    try:
        register_job(
            table_name=TABLE_NAME,
            region=REGION,
            job_id=job_id,
            user_id=user_id,
            pdf_key=pdf_key,
        )
    except Exception:
        logger.exception("Could not register job %s", job_id)
        yield {
            "type": "error",
            "job_id": job_id,
            "error": "An internal error occurred while starting the analysis.",
        }
        return

    task = asyncio.create_task(_run_detached(pdf_key, job_id))
    _RUNNING_PIPELINES.add(task)
    task.add_done_callback(_RUNNING_PIPELINES.discard)

    # The run now outlives this response. Clients track it via the job record,
    # so returning here costs no progress even if the caller disconnects next.
    yield {
        "type": "accepted",
        "stage": "init",
        "message": f"Analysis job {job_id} started",
        "job_id": job_id,
    }


if __name__ == "__main__":
    app.run()
