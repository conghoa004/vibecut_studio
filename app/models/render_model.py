"""Domain and Pydantic models for FFmpeg render configuration and job state."""

from datetime import datetime
from enum import Enum
from typing import List, Optional
from pydantic import BaseModel, Field


class BackgroundType(str, Enum):
    """Visual background source type."""

    VIDEO = "video"
    IMAGE = "image"


class VideoMode(str, Enum):
    """Video processing strategy."""

    COPY = "copy"
    REENCODE = "reencode"


class VideoEncoder(str, Enum):
    """Video hardware/software encoder preference for re-encoding."""

    AUTO = "auto"
    NVENC = "h264_nvenc"
    QSV = "h264_qsv"
    AMF = "h264_amf"
    CPU = "libx264"


class RenderStatus(str, Enum):
    """Lifecycle states of a playlist render job."""

    IDLE = "idle"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class RenderJob(BaseModel):
    """Live state of the active or most recent render job."""

    job_id: str
    status: RenderStatus = RenderStatus.IDLE
    progress_percent: float = 0.0
    processed_seconds: float = 0.0
    total_seconds: float = 0.0
    processed_hms: str = "00:00:00"
    total_hms: str = "00:00:00"
    speed_x: float = 0.0
    eta_display: str = "--"
    elapsed_seconds: float = 0.0
    elapsed_display: str = "0s"
    loop_count: int = 0
    track_count: int = 0
    background_type: BackgroundType = BackgroundType.VIDEO
    background_filename: str = ""
    video_filename: str = ""
    output_filename: str = ""
    chapters_filename: str = "youtube_timestamps.txt"
    video_mode: VideoMode = VideoMode.COPY
    video_encoder: str = "auto"
    audio_bitrate: str = "320k"
    output_size_display: Optional[str] = None
    error_message: Optional[str] = None
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None
    logs: List[str] = Field(default_factory=list)


class OutputFileItem(BaseModel):
    """Represents a rendered output file in the output directory or workspace root."""

    filename: str
    relative_path: str
    file_type: str  # "video" or "chapters"
    size_bytes: int
    size_display: str
    modified_at: str
    duration_hms: Optional[str] = None
    download_url: str
    preview_url: Optional[str] = None
