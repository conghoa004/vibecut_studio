"""Media discovery, metadata probing, upload/delete, and YouTube chapter calculation."""

from pathlib import Path
import re
import subprocess
import urllib.parse
import wave
from typing import Dict, List, Optional, Sequence, Tuple

from fastapi import UploadFile

from app.config import (
    AUDIO_EXTS,
    IMAGE_DIR,
    IMAGE_EXTS,
    MUSIC_DIR,
    VIDEO_DIR,
    VIDEO_EXTS,
    detect_ffmpeg_binary,
    ensure_directories,
)
from app.models.media_model import (
    AudioTrack,
    ImageAsset,
    MediaLibraryState,
    PlaylistSummary,
    VideoAsset,
    YouTubeChapter,
)


def natural_sort_key(value: object) -> List[object]:
    """Natural sort key so '2 - Song' comes before '10 - Song'."""
    return [int(text) if text.isdigit() else text.lower() for text in re.split(r"(\d+)", str(value))]


def format_bytes(size_bytes: int) -> str:
    """Format byte size into human-readable units."""
    if size_bytes < 1024:
        return f"{size_bytes} B"
    kb = size_bytes / 1024
    if kb < 1024:
        return f"{kb:.1f} KB"
    mb = kb / 1024
    if mb < 1024:
        return f"{mb:.2f} MB"
    gb = mb / 1024
    return f"{gb:.2f} GB"


def format_time_hms(seconds: float) -> str:
    """Format seconds as HH:MM:SS."""
    total_sec = max(0, int(round(seconds)))
    h = total_sec // 3600
    m = (total_sec % 3600) // 60
    s = total_sec % 60
    return f"{h:02d}:{m:02d}:{s:02d}"


def format_youtube_chapter(seconds: float, total_duration: float) -> str:
    """Format chapter timestamp according to YouTube Chapters rules."""
    total_sec = max(0, int(round(seconds)))
    h = total_sec // 3600
    m = (total_sec % 3600) // 60
    s = total_sec % 60
    if total_duration >= 3600:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def safe_resolve_under(base_dir: Path, relative_id: str) -> Path:
    """Resolve a relative path safely inside base_dir, raising ValueError on traversal."""
    cleaned = relative_id.strip().lstrip("/\\")
    if not cleaned:
        raise ValueError("Đường dẫn tệp không hợp lệ.")
    base_resolved = base_dir.resolve()
    candidate = (base_resolved / cleaned).resolve()
    try:
        candidate.relative_to(base_resolved)
    except ValueError as exc:
        raise ValueError("Truy cập đường dẫn ngoài thư mục cho phép.") from exc
    return candidate


def sanitize_filename(filename: str) -> str:
    """Strip directory components and dangerous characters from uploaded filenames."""
    name = Path(filename).name.strip()
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name)
    if not name or name in {".", ".."}:
        raise ValueError("Tên tệp không hợp lệ.")
    return name


class MediaService:
    """Service responsible for scanning, probing, and managing audio & video assets."""

    def __init__(self) -> None:
        self._probe_cache: Dict[Tuple[str, float, int], Tuple[float, Optional[str], Optional[str]]] = {}

    def _get_wav_duration(self, path: Path) -> Optional[float]:
        try:
            with wave.open(str(path), "rb") as wav:
                frames = wav.getnframes()
                rate = wav.getframerate()
                if rate > 0:
                    return frames / float(rate)
        except Exception:
            return None
        return None

    def probe_media(self, file_path: Path, ffmpeg_bin: Optional[str]) -> Tuple[float, Optional[str], Optional[str]]:
        """Return (duration_seconds, resolution, fps) with mtime+size caching."""
        stat = file_path.stat()
        cache_key = (str(file_path.resolve()), stat.st_mtime, stat.st_size)
        if cache_key in self._probe_cache:
            return self._probe_cache[cache_key]

        duration = 0.0
        resolution: Optional[str] = None
        fps: Optional[str] = None

        if file_path.suffix.lower() == ".wav":
            wav_dur = self._get_wav_duration(file_path)
            if wav_dur is not None:
                result = (wav_dur, None, None)
                self._probe_cache[cache_key] = result
                return result

        if ffmpeg_bin:
            try:
                proc = subprocess.run(
                    [ffmpeg_bin, "-i", str(file_path.resolve())],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=15,
                )
                stderr = proc.stderr or ""
                dur_match = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.?\d*)", stderr)
                if dur_match:
                    h, m, s = float(dur_match.group(1)), float(dur_match.group(2)), float(dur_match.group(3))
                    duration = h * 3600 + m * 60 + s

                if file_path.suffix.lower() in VIDEO_EXTS or file_path.suffix.lower() in IMAGE_EXTS:
                    res_match = re.search(r"Video:.*?,\s*(\d{2,5}x\d{2,5})", stderr)
                    if res_match:
                        resolution = res_match.group(1)
                    if file_path.suffix.lower() in VIDEO_EXTS:
                        fps_match = re.search(r"(\d+(?:\.\d+)?)\s*fps", stderr)
                        if fps_match:
                            fps = f"{fps_match.group(1)} fps"
            except Exception:
                pass

        result = (duration, resolution, fps)
        self._probe_cache[cache_key] = result
        return result

    def scan_audio_tracks(self, ffmpeg_bin: Optional[str] = None) -> List[AudioTrack]:
        """Scan music directory recursively and return naturally sorted AudioTracks."""
        ensure_directories()
        if ffmpeg_bin is None:
            ffmpeg_bin = detect_ffmpeg_binary()

        files = [
            p
            for p in MUSIC_DIR.rglob("*")
            if p.is_file() and p.suffix.lower() in AUDIO_EXTS
        ]
        files.sort(key=lambda p: natural_sort_key(p.relative_to(MUSIC_DIR).as_posix()))

        tracks: List[AudioTrack] = []
        for idx, path in enumerate(files, start=1):
            rel_id = path.relative_to(MUSIC_DIR).as_posix()
            size = path.stat().st_size
            duration, _, _ = self.probe_media(path, ffmpeg_bin)
            encoded_id = urllib.parse.quote(rel_id, safe="")
            tracks.append(
                AudioTrack(
                    id=rel_id,
                    filename=path.name,
                    title=path.stem,
                    extension=path.suffix.lower(),
                    size_bytes=size,
                    size_display=format_bytes(size),
                    duration_seconds=round(duration, 3),
                    duration_hms=format_time_hms(duration),
                    order_index=idx,
                    preview_url=f"/api/media/stream/audio?file_id={encoded_id}",
                )
            )
        return tracks

    def scan_video_assets(self, ffmpeg_bin: Optional[str] = None) -> List[VideoAsset]:
        """Scan video directory recursively and return VideoAssets."""
        ensure_directories()
        if ffmpeg_bin is None:
            ffmpeg_bin = detect_ffmpeg_binary()

        files = [
            p
            for p in VIDEO_DIR.rglob("*")
            if p.is_file() and p.suffix.lower() in VIDEO_EXTS and "output" not in p.name.lower()
        ]
        files.sort(key=lambda p: natural_sort_key(p.relative_to(VIDEO_DIR).as_posix()))

        assets: List[VideoAsset] = []
        for path in files:
            rel_id = path.relative_to(VIDEO_DIR).as_posix()
            size = path.stat().st_size
            duration, resolution, fps = self.probe_media(path, ffmpeg_bin)
            encoded_id = urllib.parse.quote(rel_id, safe="")
            assets.append(
                VideoAsset(
                    id=rel_id,
                    filename=path.name,
                    extension=path.suffix.lower(),
                    size_bytes=size,
                    size_display=format_bytes(size),
                    duration_seconds=round(duration, 3),
                    duration_hms=format_time_hms(duration),
                    resolution=resolution,
                    fps=fps,
                    preview_url=f"/api/media/stream/video?file_id={encoded_id}",
                )
            )
        return assets

    def scan_image_assets(self, ffmpeg_bin: Optional[str] = None) -> List[ImageAsset]:
        """Scan image directory recursively and return ImageAssets."""
        ensure_directories()
        if ffmpeg_bin is None:
            ffmpeg_bin = detect_ffmpeg_binary()

        files = [
            p
            for p in IMAGE_DIR.rglob("*")
            if p.is_file() and p.suffix.lower() in IMAGE_EXTS
        ]
        files.sort(key=lambda p: natural_sort_key(p.relative_to(IMAGE_DIR).as_posix()))

        assets: List[ImageAsset] = []
        for path in files:
            rel_id = path.relative_to(IMAGE_DIR).as_posix()
            size = path.stat().st_size
            _, resolution, _ = self.probe_media(path, ffmpeg_bin)
            encoded_id = urllib.parse.quote(rel_id, safe="")
            assets.append(
                ImageAsset(
                    id=rel_id,
                    filename=path.name,
                    extension=path.suffix.lower(),
                    size_bytes=size,
                    size_display=format_bytes(size),
                    resolution=resolution,
                    preview_url=f"/api/media/stream/image?file_id={encoded_id}",
                )
            )
        return assets

    def build_playlist_summary(
        self,
        tracks: Sequence[AudioTrack],
        selected_video: Optional[VideoAsset] = None,
        selected_image: Optional[ImageAsset] = None,
        background_type: str = "video",
    ) -> PlaylistSummary:
        """Compute total duration, loop count, and YouTube Chapters for ordered tracks."""
        total_duration = sum(t.duration_seconds for t in tracks)
        total_size = sum(t.size_bytes for t in tracks)

        loop_count = 0
        if (
            background_type == "video"
            and selected_video
            and selected_video.duration_seconds > 0
            and total_duration > 0
        ):
            loop_count = int(total_duration // selected_video.duration_seconds) + 2

        chapters: List[YouTubeChapter] = []
        chapter_lines: List[str] = []
        current_time = 0.0
        for track in tracks:
            ts = format_youtube_chapter(current_time, total_duration)
            chapters.append(
                YouTubeChapter(
                    timestamp=ts,
                    title=track.title,
                    start_seconds=round(current_time, 3),
                    duration_seconds=track.duration_seconds,
                )
            )
            chapter_lines.append(f"{ts} - {track.title}")
            current_time += track.duration_seconds

        return PlaylistSummary(
            track_count=len(tracks),
            total_duration_seconds=round(total_duration, 3),
            total_duration_hms=format_time_hms(total_duration),
            total_duration_hours=round(total_duration / 3600.0, 2) if total_duration > 0 else 0.0,
            total_audio_size_display=format_bytes(total_size),
            background_type=background_type,
            selected_video=selected_video,
            selected_image=selected_image,
            loop_count=loop_count,
            chapters=chapters,
            chapters_text="\n".join(chapter_lines),
        )

    def get_library_state(
        self,
        selected_video_id: Optional[str] = None,
        selected_image_id: Optional[str] = None,
        background_type: str = "video",
        selected_track_ids: Optional[List[str]] = None,
    ) -> MediaLibraryState:
        """Return complete MediaLibraryState for Views and APIs."""
        ffmpeg_bin = detect_ffmpeg_binary()
        all_tracks = self.scan_audio_tracks(ffmpeg_bin)
        all_videos = self.scan_video_assets(ffmpeg_bin)
        all_images = self.scan_image_assets(ffmpeg_bin)

        selected_video: Optional[VideoAsset] = None
        if selected_video_id:
            selected_video = next((v for v in all_videos if v.id == selected_video_id), None)
        if selected_video is None and all_videos:
            selected_video = all_videos[0]

        selected_image: Optional[ImageAsset] = None
        if selected_image_id:
            selected_image = next((img for img in all_images if img.id == selected_image_id), None)
        if selected_image is None and all_images:
            selected_image = all_images[0]

        if selected_track_ids is not None:
            track_map = {t.id: t for t in all_tracks}
            active_tracks = [track_map[tid] for tid in selected_track_ids if tid in track_map]
        else:
            active_tracks = all_tracks

        normalized_bg = "image" if background_type == "image" else "video"
        summary = self.build_playlist_summary(
            active_tracks,
            selected_video=selected_video,
            selected_image=selected_image,
            background_type=normalized_bg,
        )
        return MediaLibraryState(
            ffmpeg_available=ffmpeg_bin is not None,
            ffmpeg_path=ffmpeg_bin,
            audio_tracks=all_tracks,
            video_assets=all_videos,
            image_assets=all_images,
            summary=summary,
        )

    async def save_uploaded_files(self, files: List[UploadFile], media_kind: str) -> List[str]:
        """Save uploaded audio, video, or image files into the appropriate directory."""
        ensure_directories()
        if media_kind == "audio":
            target_dir = MUSIC_DIR
            allowed_exts = AUDIO_EXTS
        elif media_kind == "video":
            target_dir = VIDEO_DIR
            allowed_exts = VIDEO_EXTS
        elif media_kind == "image":
            target_dir = IMAGE_DIR
            allowed_exts = IMAGE_EXTS
        else:
            raise ValueError("Loại media không hợp lệ (chỉ chấp nhận 'audio', 'video' hoặc 'image').")

        saved_names: List[str] = []
        for upload in files:
            if not upload.filename:
                continue
            safe_name = sanitize_filename(upload.filename)
            ext = Path(safe_name).suffix.lower()
            if ext not in allowed_exts:
                raise ValueError(
                    f"Định dạng tệp '{safe_name}' không được hỗ trợ cho {media_kind}. "
                    f"Hỗ trợ: {', '.join(sorted(allowed_exts))}"
                )
            dest = target_dir / safe_name
            with open(dest, "wb") as out_fp:
                while True:
                    chunk = await upload.read(1024 * 1024)
                    if not chunk:
                        break
                    out_fp.write(chunk)
            await upload.close()
            saved_names.append(safe_name)

        return saved_names

    def delete_media_file(self, media_kind: str, file_id: str) -> str:
        """Delete an audio, video, or image file safely by relative ID."""
        if media_kind == "audio":
            base_dir = MUSIC_DIR
        elif media_kind == "video":
            base_dir = VIDEO_DIR
        elif media_kind == "image":
            base_dir = IMAGE_DIR
        else:
            raise ValueError("Loại media không hợp lệ.")

        target = safe_resolve_under(base_dir, file_id)
        if not target.is_file():
            raise FileNotFoundError(f"Không tìm thấy tệp '{file_id}'.")
        name = target.name
        target.unlink()
        return name


media_service = MediaService()
