"""Media Controller: API endpoints for scanning, uploading, previewing, and deleting media."""

from typing import List, Optional
from fastapi import APIRouter, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse

from app.config import IMAGE_DIR, MUSIC_DIR, VIDEO_DIR
from app.models.media_model import MediaLibraryState
from app.services.media_service import media_service, safe_resolve_under

router = APIRouter(prefix="/api/media", tags=["Media API"])


@router.get("/state", response_model=MediaLibraryState)
async def get_media_state(
    video_id: Optional[str] = Query(default=None),
    image_id: Optional[str] = Query(default=None),
    background_type: str = Query(default="video"),
) -> MediaLibraryState:
    """Scan local music/, video/, and image/ folders and return current media library state."""
    return media_service.get_library_state(
        selected_video_id=video_id,
        selected_image_id=image_id,
        background_type=background_type,
    )


@router.post("/upload/{media_kind}")
async def upload_media_files(
    media_kind: str,
    files: List[UploadFile] = File(...),
    include_state: bool = Query(default=False),
) -> dict:
    """Upload one or more audio, video, or image files."""
    try:
        saved = await media_service.save_uploaded_files(files, media_kind)
        if not saved:
            raise HTTPException(status_code=400, detail="Không có tệp nào được tải lên.")
        payload: dict = {
            "message": f"Đã tải lên {len(saved)} tệp thành công.",
            "uploaded": saved,
        }
        if include_state:
            payload["state"] = media_service.get_library_state()
        return payload
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.delete("/{media_kind}")
async def delete_media_file(
    media_kind: str,
    file_id: str = Query(..., min_length=1),
) -> dict:
    """Delete an audio or video file by its relative ID."""
    try:
        deleted_name = media_service.delete_media_file(media_kind, file_id)
        return {
            "message": f"Đã xóa tệp '{deleted_name}'.",
            "deleted": deleted_name,
        }
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/stream/{media_kind}")
async def stream_media_file(
    media_kind: str,
    file_id: str = Query(..., min_length=1),
) -> FileResponse:
    """Stream an audio or video file for browser preview."""
    if media_kind == "audio":
        base_dir = MUSIC_DIR
    elif media_kind == "video":
        base_dir = VIDEO_DIR
    elif media_kind == "image":
        base_dir = IMAGE_DIR
    else:
        raise HTTPException(status_code=400, detail="Loại media không hợp lệ.")

    try:
        target = safe_resolve_under(base_dir, file_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if not target.is_file():
        raise HTTPException(status_code=404, detail="Không tìm thấy tệp media.")

    return FileResponse(path=target, filename=target.name)
