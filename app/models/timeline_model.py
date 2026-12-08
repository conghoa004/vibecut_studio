"""Timeline NLE Pydantic models for CapCut-style web video editor."""

from enum import Enum
from typing import List, Literal, Optional
from pydantic import BaseModel, Field

from app.models.render_model import VideoEncoder, VideoMode


class AspectRatio(str, Enum):
    """Canvas aspect ratio presets."""

    RATIO_16_9 = "16:9"
    RATIO_9_16 = "9:16"
    RATIO_1_1 = "1:1"


class ExportResolution(str, Enum):
    """Output resolution presets."""

    ORIGINAL = "original"
    RES_720P = "720p"
    RES_1080P = "1080p"
    RES_1440P = "1440p"


class VisualClip(BaseModel):
    """A video or static image clip placed on Track V1."""

    id: str
    media_type: Literal["video", "image"]
    media_id: str
    title: str
    source_duration: float = Field(default=5.0, ge=0.0)
    trim_start: float = Field(default=0.0, ge=0.0)
    duration: float = Field(default=5.0, gt=0.0)
    speed: float = Field(default=1.0, ge=0.5, le=2.0)
    fit_mode: Literal["contain", "cover"] = "contain"
    flip_h: bool = False
    scale: float = Field(default=1.0, ge=0.5, le=2.0)
    filter_preset: str = Field(default="none", max_length=30)
    brightness: float = Field(default=0.0, ge=-0.5, le=0.5)
    contrast: float = Field(default=1.0, ge=0.5, le=2.0)
    saturation: float = Field(default=1.0, ge=0.0, le=2.0)
    fade_in: float = Field(default=0.0, ge=0.0, le=10.0)
    fade_out: float = Field(default=0.0, ge=0.0, le=10.0)


class AudioClip(BaseModel):
    """An audio track clip placed on Track A1."""

    id: str
    media_id: str
    title: str
    source_duration: float = Field(default=0.0, ge=0.0)
    trim_start: float = Field(default=0.0, ge=0.0)
    duration: float = Field(default=1.0, gt=0.0)
    volume: float = Field(default=1.0, ge=0.0, le=2.0)
    speed: float = Field(default=1.0, ge=0.5, le=2.0)
    fade_in: float = Field(default=0.0, ge=0.0, le=10.0)
    fade_out: float = Field(default=0.0, ge=0.0, le=10.0)


class TextOverlayClip(BaseModel):
    """A text/title overlay clip placed on Track T."""

    id: str
    text: str = Field(..., min_length=1, max_length=300)
    start_time: float = Field(default=0.0, ge=0.0)
    duration: float = Field(default=5.0, gt=0.0)
    position: Literal["top", "center", "bottom"] = "bottom"
    x_pct: Optional[float] = Field(default=None, ge=0.0, le=100.0)
    y_pct: Optional[float] = Field(default=None, ge=0.0, le=100.0)
    font_size: int = Field(default=44, ge=14, le=120)
    color: str = Field(default="#ffffff", pattern=r"^#[0-9a-fA-F]{6}$")
    bg_opacity: float = Field(default=0.55, ge=0.0, le=0.95)


class TimelineProject(BaseModel):
    """Complete multi-track NLE project payload sent from the Web Editor for export."""

    name: str = Field(default="CapCut Web Project", max_length=120)
    aspect_ratio: AspectRatio = AspectRatio.RATIO_16_9
    resolution: ExportResolution = ExportResolution.ORIGINAL
    fps: int = Field(default=30, ge=15, le=60)
    auto_fit_visual: bool = True
    auto_fit_audio2: bool = True
    visual_clips: List[VisualClip] = Field(default_factory=list)
    audio_clips: List[AudioClip] = Field(default_factory=list)
    audio2_clips: List[AudioClip] = Field(default_factory=list)
    text_clips: List[TextOverlayClip] = Field(default_factory=list)
    video_mode: VideoMode = VideoMode.COPY
    video_encoder: VideoEncoder = VideoEncoder.AUTO
    visual_track_volume: float = Field(default=0.0, ge=0.0, le=2.0)
    audio_track_volume: float = Field(default=1.0, ge=0.0, le=2.0)
    audio2_track_volume: float = Field(default=1.0, ge=0.0, le=2.0)
    audio_bitrate: str = Field(default="320k", pattern=r"^(128k|192k|256k|320k)$")
    output_filename: str = Field(default="final_playlist_video.mp4", min_length=1, max_length=120)
