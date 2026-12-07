"""Domain and Pydantic models for audio tracks, video loops, and YouTube chapters."""

from typing import List, Optional
from pydantic import BaseModel, Field


class AudioTrack(BaseModel):
    """Represents a single audio track discovered in the music directory."""

    id: str = Field(..., description="Relative POSIX path identifier from music directory")
    filename: str
    title: str
    extension: str
    size_bytes: int
    size_display: str
    duration_seconds: float
    duration_hms: str
    order_index: int
    preview_url: str


class VideoAsset(BaseModel):
    """Represents a loopable background video file in the video directory."""

    id: str = Field(..., description="Relative POSIX path identifier from video directory")
    filename: str
    extension: str
    size_bytes: int
    size_display: str
    duration_seconds: float
    duration_hms: str
    resolution: Optional[str] = None
    fps: Optional[str] = None
    preview_url: str


class ImageAsset(BaseModel):
    """Represents a static background image file in the image directory."""

    id: str = Field(..., description="Relative POSIX path identifier from image directory")
    filename: str
    extension: str
    size_bytes: int
    size_display: str
    resolution: Optional[str] = None
    preview_url: str


class YouTubeChapter(BaseModel):
    """Represents one timestamp line in YouTube Chapters format."""

    timestamp: str
    title: str
    start_seconds: float
    duration_seconds: float


class PlaylistSummary(BaseModel):
    """Calculated playlist metrics based on selected tracks and video loop."""

    track_count: int
    total_duration_seconds: float
    total_duration_hms: str
    total_duration_hours: float
    total_audio_size_display: str
    background_type: str = "video"
    selected_video: Optional[VideoAsset] = None
    selected_image: Optional[ImageAsset] = None
    loop_count: int = 0
    chapters: List[YouTubeChapter] = Field(default_factory=list)
    chapters_text: str = ""


class MediaLibraryState(BaseModel):
    """Full snapshot of discovered music, video, image assets, and system readiness."""

    ffmpeg_available: bool
    ffmpeg_path: Optional[str] = None
    audio_tracks: List[AudioTrack]
    video_assets: List[VideoAsset]
    image_assets: List[ImageAsset]
    summary: PlaylistSummary
