"""Studio View Controller: renders the VibeCut Studio MVC HTML View."""

from fastapi import APIRouter, Request
from fastapi.responses import HTMLResponse
from fastapi.templating import Jinja2Templates

from app.config import (
    AUDIO_EXTS,
    IMAGE_DIR,
    IMAGE_EXTS,
    MUSIC_DIR,
    OUTPUT_DIR,
    VIDEO_DIR,
    VIDEO_EXTS,
    VIEWS_DIR,
)
from app.services.media_service import media_service
from app.services.render_service import render_service

router = APIRouter(tags=["Studio"])
templates = Jinja2Templates(directory=str(VIEWS_DIR))


@router.get("/", response_class=HTMLResponse)
async def studio_page(request: Request) -> HTMLResponse:
    """Render the VibeCut Studio web video & playlist editor."""
    library = media_service.get_library_state()
    job = render_service.get_current_job()
    outputs = render_service.list_outputs()
    return templates.TemplateResponse(
        request=request,
        name="editor.html",
        context={
            "page_title": "Trình dựng Video",
            "library": library,
            "library_json": library.model_dump_json(),
            "job": job,
            "job_json": job.model_dump_json(),
            "outputs_count": len(outputs),
            "audio_exts": ", ".join(sorted(AUDIO_EXTS)),
            "video_exts": ", ".join(sorted(VIDEO_EXTS)),
            "image_exts": ", ".join(sorted(IMAGE_EXTS)),
            "music_dir": str(MUSIC_DIR),
            "video_dir": str(VIDEO_DIR),
            "image_dir": str(IMAGE_DIR),
            "output_dir": str(OUTPUT_DIR),
        },
    )
