"""Blueprint analysis pipeline adapted for S3 I/O and SSE progress streaming."""

import asyncio
import json
import logging
import tempfile
import time
from pathlib import Path
from typing import AsyncGenerator

from blueprint_analyzer.agents import (
    analyze_pages_parallel,
    create_auditor,
    create_material_summarizer,
    create_pdf_splitter,
    create_project_summarizer,
    create_remediator,
    extract_materials_parallel,
)
from blueprint_analyzer.storage import DynamoDBJobs, S3Storage

logger = logging.getLogger(__name__)


class _StageTracker:
    """Records the step in flight so a failure can be attributed to it.

    The label is user-safe (it reuses the progress message already streamed to the
    client) so it can be stored on the job record without leaking internals.
    """

    def __init__(self) -> None:
        self.label = "starting up"


def job_output_prefix(job_id: str) -> str:
    """S3 prefix every artifact for a job is written under."""
    return f"outputs/{job_id}"


def register_job(
    *,
    table_name: str,
    region: str,
    job_id: str,
    user_id: str,
    pdf_key: str,
) -> None:
    """Create the job record before the pipeline starts.

    The caller runs this while it still owns the request, so a client that begins
    polling the moment it receives the job id always finds a record. `run_pipeline`
    assumes the record already exists.
    """
    DynamoDBJobs(table_name, region).create_job(
        job_id, user_id, pdf_key, job_output_prefix(job_id)
    )


async def _to_thread(func, *args, **kwargs):
    """Run blocking work off the event loop.

    Every stage below is synchronous and minutes long. Left on the loop it blocks
    the runtime's own HTTP server, so `/ping` stops answering and AgentCore
    recycles the container mid-run. Handing the work to a thread keeps the loop
    free to report health while a stage is in flight.
    """
    return await asyncio.to_thread(func, *args, **kwargs)


async def _upload_batch(s3: S3Storage, files: list[Path], prefix: str) -> None:
    """Upload a batch of files in one thread hop rather than one per file."""

    def _upload() -> None:
        for path in files:
            s3.upload_file(str(path), f"{prefix}/{path.name}")

    await _to_thread(_upload)


async def run_pipeline(
    pdf_key: str,
    bucket_name: str,
    table_name: str,
    job_id: str,
    region: str,
) -> AsyncGenerator[dict, None]:
    """Run the blueprint analysis pipeline (6-8 stages depending on audit results).

    The job record must already exist - call `register_job` first.

    Stages 7-8 (remediation + re-audit) only run if the initial audit finds
    critical or major issues.

    Yields progress events as dicts for SSE streaming. If a stage raises, the job
    record is marked failed before the exception propagates, so clients polling the
    job never see a dead run stuck at "processing".
    """
    s3 = S3Storage(bucket_name, region)
    db = DynamoDBJobs(table_name, region)
    output_prefix = job_output_prefix(job_id)

    pipeline_start = time.time()
    tracker = _StageTracker()

    try:
        async for event in _run_stages(
            s3=s3,
            db=db,
            pdf_key=pdf_key,
            job_id=job_id,
            output_prefix=output_prefix,
            tracker=tracker,
        ):
            yield event
    except asyncio.CancelledError:
        # Cancellation derives from BaseException, so it would otherwise slip past
        # the handler below and leave the record stuck at "processing" - the exact
        # failure mode this reporting exists to prevent. Write the status with a
        # blocking call rather than `_to_thread`: awaiting inside a cancelled task
        # re-raises immediately and the record would never be updated.
        logger.warning("Pipeline cancelled for job %s while %s", job_id, tracker.label)
        db.fail_job(job_id, f"Analysis was interrupted while {tracker.label}")
        raise
    except Exception:
        logger.exception("Pipeline failed for job %s while %s", job_id, tracker.label)
        db.fail_job(job_id, f"Analysis failed while {tracker.label}")
        raise

    # Mark job complete
    total_time = time.time() - pipeline_start
    await _to_thread(db.complete_job, job_id, output_prefix)

    yield {
        "type": "complete",
        "job_id": job_id,
        "total_time_seconds": round(total_time, 1),
        "output_prefix": output_prefix,
        "results": {
            "project_summary": f"{output_prefix}/project_summary.json",
            "project_summary_raw": f"{output_prefix}/project_summary.md",
            "material_estimate": f"{output_prefix}/material_estimate.json",
            "material_estimate_raw": f"{output_prefix}/material_estimate.md",
            "audit_report": f"{output_prefix}/audit_report.json",
            "audit_report_raw": f"{output_prefix}/audit_report.md",
        },
    }


async def _run_stages(
    *,
    s3: S3Storage,
    db: DynamoDBJobs,
    pdf_key: str,
    job_id: str,
    output_prefix: str,
    tracker: _StageTracker,
) -> AsyncGenerator[dict, None]:
    """Run every analysis stage, yielding progress events as they happen."""
    with tempfile.TemporaryDirectory() as tmpdir:
        work_dir = Path(tmpdir)
        pages_dir = work_dir / "pages"
        analysis_dir = work_dir / "analysis"
        materials_dir = work_dir / "materials"
        pages_dir.mkdir()
        analysis_dir.mkdir()
        materials_dir.mkdir()

        # Download PDF from S3
        pdf_path = work_dir / "blueprint.pdf"
        tracker.label = "downloading the PDF"
        yield _progress("download", "Downloading PDF from S3...")
        await _to_thread(s3.download_file, pdf_key, str(pdf_path))
        yield _progress("download", "PDF downloaded successfully")

        # Stage 1: Split PDF into page images
        yield _stage_start(1, "Splitting PDF into pages", tracker)
        await _to_thread(db.update_progress, job_id, "stage_1", "Splitting PDF")

        stage_start = time.time()
        splitter = create_pdf_splitter()
        await _to_thread(
            splitter,
            f"Split the blueprint PDF at: {pdf_path}\n"
            f"Save page images to: {pages_dir}",
        )

        page_count = len(list(pages_dir.glob("page_*.png")))
        yield _stage_done(1, f"Split into {page_count} pages", time.time() - stage_start)

        # Upload page images to S3
        await _upload_batch(
            s3, sorted(pages_dir.glob("page_*.png")), f"{output_prefix}/pages"
        )

        # Stage 2: Parallel page analysis
        yield _stage_start(2, f"Analyzing {page_count} pages (vision)", tracker)
        await _to_thread(db.update_progress, job_id, "stage_2", f"Analyzing {page_count} pages")

        stage_start = time.time()
        await _to_thread(
            analyze_pages_parallel, str(pages_dir), str(analysis_dir), max_workers=4
        )
        yield _stage_done(2, f"Analyzed {page_count} pages", time.time() - stage_start)

        # Upload analyses to S3 (both JSON and MD)
        await _upload_batch(
            s3, sorted(analysis_dir.glob("page_*_analysis.json")), f"{output_prefix}/analysis"
        )
        await _upload_batch(
            s3, sorted(analysis_dir.glob("page_*_analysis.md")), f"{output_prefix}/analysis"
        )

        # Stage 3: Material extraction
        yield _stage_start(3, f"Extracting materials from {page_count} pages", tracker)
        await _to_thread(db.update_progress, job_id, "stage_3", "Extracting materials")

        stage_start = time.time()
        await _to_thread(
            extract_materials_parallel, str(analysis_dir), str(materials_dir), max_workers=4
        )
        yield _stage_done(3, "Materials extracted", time.time() - stage_start)

        # Upload materials to S3 (both JSON and MD)
        await _upload_batch(
            s3, sorted(materials_dir.glob("page_*_materials.json")), f"{output_prefix}/materials"
        )
        await _upload_batch(
            s3, sorted(materials_dir.glob("page_*_materials.md")), f"{output_prefix}/materials"
        )

        # Stage 4: Material summary
        yield _stage_start(4, "Consolidating material estimate", tracker)
        await _to_thread(db.update_progress, job_id, "stage_4", "Material summary")

        stage_start = time.time()
        material_summarizer = create_material_summarizer()
        material_estimate_path = work_dir / "material_estimate"
        await _to_thread(
            material_summarizer,
            f"Read all material takeoff JSON files in: {materials_dir}\n"
            f"Save the consolidated material estimate to output_path: {material_estimate_path}",
        )
        await _upload_batch(
            s3,
            [work_dir / "material_estimate.json", work_dir / "material_estimate.md"],
            output_prefix,
        )
        yield _stage_done(4, "Material estimate complete", time.time() - stage_start)

        # Stage 5: Project summary
        yield _stage_start(5, "Generating project summary", tracker)
        await _to_thread(db.update_progress, job_id, "stage_5", "Project summary")

        stage_start = time.time()
        summarizer = create_project_summarizer()
        project_summary_path = work_dir / "project_summary"
        await _to_thread(
            summarizer,
            f"Read all page analysis JSON files in: {analysis_dir}\n"
            f"Save the project summary to output_path: {project_summary_path}",
        )
        await _upload_batch(
            s3,
            [work_dir / "project_summary.json", work_dir / "project_summary.md"],
            output_prefix,
        )
        yield _stage_done(5, "Project summary complete", time.time() - stage_start)

        # Stage 6: Audit
        yield _stage_start(6, "Running audit", tracker)
        await _to_thread(db.update_progress, job_id, "stage_6", "Auditing")

        stage_start = time.time()
        auditor = create_auditor()
        audit_report_path = work_dir / "audit_report"
        await _to_thread(
            auditor,
            f"Read all page analysis JSON files in: {analysis_dir}\n"
            f"Read the project summary at: {work_dir / 'project_summary.json'}\n"
            f"Save the audit report to output_path: {audit_report_path}",
        )
        await _upload_batch(
            s3,
            [work_dir / "audit_report.json", work_dir / "audit_report.md"],
            output_prefix,
        )
        yield _stage_done(6, "Audit complete", time.time() - stage_start)

        # Stage 7: Remediation — re-generate project summary if audit found issues
        audit_data = json.loads((work_dir / "audit_report.json").read_text())
        audit_summary = audit_data.get("summary", {})
        critical_count = audit_summary.get("critical_count", 0)
        major_count = audit_summary.get("major_count", 0)

        if critical_count > 0 or major_count > 0:
            yield _stage_start(7, "Remediating project summary based on audit findings", tracker)
            await _to_thread(db.update_progress, job_id, "stage_7", "Remediating")

            stage_start = time.time()
            remediator = create_remediator()
            remediated_path = work_dir / "project_summary"
            await _to_thread(
                remediator,
                f"Read the audit report at: {work_dir / 'audit_report.json'}\n"
                f"Read the original project summary at: {work_dir / 'project_summary.json'}\n"
                f"Read all page analysis JSON files in: {analysis_dir}\n"
                f"Produce a corrected project summary that addresses all audit findings.\n"
                f"Save the corrected project summary to output_path: {remediated_path}",
            )
            await _upload_batch(
                s3,
                [work_dir / "project_summary.json", work_dir / "project_summary.md"],
                output_prefix,
            )
            yield _stage_done(7, "Remediation complete", time.time() - stage_start)

            # Re-audit against the corrected summary
            yield _stage_start(8, "Re-auditing corrected summary", tracker)
            await _to_thread(db.update_progress, job_id, "stage_8", "Re-auditing")

            stage_start = time.time()
            auditor = create_auditor()
            audit_report_path = work_dir / "audit_report"
            await _to_thread(
                auditor,
                f"Read all page analysis JSON files in: {analysis_dir}\n"
                f"Read the project summary at: {work_dir / 'project_summary.json'}\n"
                f"Save the audit report to output_path: {audit_report_path}",
            )
            await _upload_batch(
                s3,
                [work_dir / "audit_report.json", work_dir / "audit_report.md"],
                output_prefix,
            )
            yield _stage_done(8, "Re-audit complete", time.time() - stage_start)
        else:
            yield _stage_done(7, "No remediation needed (audit passed)", 0)


def _progress(stage: str, message: str) -> dict:
    return {"type": "progress", "stage": stage, "message": message}


def _stage_start(stage_num: int, message: str, tracker: _StageTracker) -> dict:
    tracker.label = f"running stage {stage_num}: {message}"
    return {
        "type": "stage_start",
        "stage_number": stage_num,
        "total_stages": 8,
        "message": message,
    }


def _stage_done(stage_num: int, message: str, elapsed: float) -> dict:
    return {
        "type": "stage_done",
        "stage_number": stage_num,
        "total_stages": 8,
        "message": message,
        "elapsed_seconds": round(elapsed, 1),
    }
