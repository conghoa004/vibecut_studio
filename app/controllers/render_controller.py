"""Render Controller: API endpoints for starting/cancelling FFmpeg renders, SSE progress, and outputs."""

import asyncio
from typing import AsyncGenerator, List
from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse

from app.models.render_model import OutputFileItem, RenderJob, RenderStatus
from app.models.timeline_model import TimelineProject
from app.services.render_service import render_service

router = APIRouter(prefix="/api/render", tags=["Render API"])


@router.post("/timeline/start", response_model=RenderJob)
async def start_timeline_render(project: TimelineProject) -> RenderJob:
    """Compile multi-track VibeCut Studio timeline project and start FFmpeg render."""
    try:
        return render_service.start_timeline_render(project)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/cancel", response_model=RenderJob)
async def cancel_render() -> RenderJob:
    """Cancel an active FFmpeg render job."""
    return render_service.cancel_render()


@router.get("/encoders")
async def list_available_encoders() -> dict:
    """Detect available hardware GPU and CPU H.264 encoders."""
    return render_service.detect_available_encoders()


@router.get("/status", response_model=RenderJob)
async def get_render_status() -> RenderJob:
    """Return the current render job status and metrics."""
    return render_service.get_current_job()


@router.get("/events")
async def stream_render_events() -> StreamingResponse:
    """Server-Sent Events stream pushing real-time RenderJob updates."""

    async def event_generator() -> AsyncGenerator[str, None]:
        while True:
            job = render_service.get_current_job()
            payload = job.model_dump_json()
            yield f"data: {payload}\n\n"
            if job.status != RenderStatus.RUNNING:
                break
            await asyncio.sleep(0.4)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/outputs", response_model=List[OutputFileItem])
async def list_outputs() -> List[OutputFileItem]:
    """List generated MP4 videos and YouTube chapter files."""
    return render_service.list_outputs()


@router.get("/outputs/download")
async def download_output(file_id: str = Query(..., min_length=1)) -> FileResponse:
    """Download a rendered output file as attachment."""
    try:
        path = render_service.resolve_output_path(file_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return FileResponse(
        path=path,
        filename=path.name,
        media_type="application/octet-stream",
    )


@router.get("/outputs/stream")
async def stream_output_video(file_id: str = Query(..., min_length=1)) -> FileResponse:
    """Stream a rendered MP4 output inline for playback."""
    try:
        path = render_service.resolve_output_path(file_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return FileResponse(path=path, filename=path.name, media_type="video/mp4")


@router.get("/outputs/text", response_class=PlainTextResponse)
async def read_output_text(file_id: str = Query(..., min_length=1)) -> PlainTextResponse:
    """Read text contents of a generated YouTube Chapters file."""
    try:
        path = render_service.resolve_output_path(file_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if path.suffix.lower() != ".txt":
        raise HTTPException(status_code=400, detail="Chỉ hỗ trợ đọc tệp văn bản (.txt).")

    return PlainTextResponse(path.read_text(encoding="utf-8"))


@router.delete("/outputs")
async def delete_output(file_id: str = Query(..., min_length=1)) -> dict:
    """Delete a generated output file."""
    try:
        deleted = render_service.delete_output(file_id)
        return {"message": f"Đã xóa '{deleted}'.", "deleted": deleted}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
