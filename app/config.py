"""Application configuration, directory paths, and FFmpeg discovery."""

from pathlib import Path
import shutil
from typing import Optional


# BASE_DIR = Path(__file__).resolve().parent.parent
BASE_DIR = Path("/")
APP_DIR = Path(__file__).resolve().parent
VIEWS_DIR = APP_DIR / "views"
STATIC_DIR = APP_DIR / "static"

MUSIC_DIR = BASE_DIR / "music"
VIDEO_DIR = BASE_DIR / "video"
IMAGE_DIR = BASE_DIR / "image"
OUTPUT_DIR = BASE_DIR / "output"

AUDIO_EXTS = {".wav", ".mp3", ".flac", ".aac", ".ogg", ".m4a"}
VIDEO_EXTS = {".mp4", ".mkv", ".mov", ".webm", ".avi"}
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}

DEFAULT_OUTPUT_FILENAME = "final_playlist_video.mp4"
DEFAULT_CHAPTERS_FILENAME = "youtube_timestamps.txt"


def ensure_directories() -> None:
    """Create required media and output directories if they do not exist."""
    MUSIC_DIR.mkdir(parents=True, exist_ok=True)
    VIDEO_DIR.mkdir(parents=True, exist_ok=True)
    IMAGE_DIR.mkdir(parents=True, exist_ok=True)
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)


def detect_ffmpeg_binary() -> Optional[str]:
    """Locate FFmpeg executable via system PATH or imageio-ffmpeg fallback."""
    system_ffmpeg = shutil.which("ffmpeg")
    if system_ffmpeg:
        return system_ffmpeg
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except ImportError:
        return None
