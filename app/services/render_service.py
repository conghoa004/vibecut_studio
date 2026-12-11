"""Background FFmpeg playlist render orchestrator and output manager."""

from datetime import datetime
from pathlib import Path
import re
import subprocess
import threading
import time
import urllib.parse
import uuid
from typing import List, Optional

from app.config import (
    BASE_DIR,
    DEFAULT_CHAPTERS_FILENAME,
    DEFAULT_OUTPUT_FILENAME,
    IMAGE_DIR,
    MUSIC_DIR,
    OUTPUT_DIR,
    VIDEO_DIR,
    detect_ffmpeg_binary,
    ensure_directories,
)
from app.models.render_model import (
    BackgroundType,
    OutputFileItem,
    RenderJob,
    RenderStatus,
    VideoEncoder,
    VideoMode,
)
from app.models.timeline_model import (
    AspectRatio,
    ExportResolution,
    TimelineProject,
)
from app.services.media_service import (
    format_bytes,
    format_time_hms,
    format_youtube_chapter,
    media_service,
    safe_resolve_under,
    sanitize_filename,
)


GPU_ENCODER_ORDER = ("h264_nvenc", "h264_qsv", "h264_amf")

ENCODER_SPECS = {
    "h264_nvenc": {
        "label": "GPU NVIDIA (NVENC)",
        "pix_fmt": "yuv420p",
        "args": ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", "22", "-b:v", "0", "-pix_fmt", "yuv420p"],
    },
    "h264_qsv": {
        "label": "GPU Intel (Quick Sync)",
        "pix_fmt": "nv12",
        "args": ["-c:v", "h264_qsv", "-preset", "veryfast", "-global_quality", "22", "-pix_fmt", "nv12"],
    },
    "h264_amf": {
        "label": "GPU AMD (AMF)",
        "pix_fmt": "yuv420p",
        "args": ["-c:v", "h264_amf", "-quality", "balanced", "-rc", "qvbr", "-qvbr_quality_level", "22", "-pix_fmt", "yuv420p"],
    },
    "libx264": {
        "label": "CPU (libx264)",
        "pix_fmt": "yuv420p",
        "args": ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p"],
    },
}


class RenderService:
    """Thread-safe singleton service running FFmpeg playlist rendering jobs."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._current_job: RenderJob = RenderJob(job_id="idle", status=RenderStatus.IDLE)
        self._active_process: Optional[subprocess.Popen] = None
        self._cancel_requested: bool = False
        self._encoder_cache_bin: Optional[str] = None
        self._encoder_cache: Optional[dict] = None

    @staticmethod
    def _filter_complex_file_args(ffmpeg_bin: str, filter_script_file: Path) -> List[str]:
        """Select filter-script syntax supported by the active FFmpeg version."""
        try:
            res = subprocess.run(
                [ffmpeg_bin, "-version"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=5,
            )
            version_text = f"{res.stdout}\n{res.stderr}"
            match = re.search(r"ffmpeg version\s+v?(\d+)\.(\d+)", version_text, re.IGNORECASE)
            major_minor = tuple(map(int, match.groups())) if match else None
        except Exception:
            major_minor = None

        script_path = str(filter_script_file.resolve())
        if major_minor is None or major_minor < (7, 0):
            return ["-filter_complex_script", script_path]
        return ["-/filter_complex", script_path]

    def detect_available_encoders(self) -> dict:
        """Detect working hardware GPU encoders and return capability info."""
        ffmpeg_bin = detect_ffmpeg_binary()
        if not ffmpeg_bin:
            return {"available": [], "preferred_gpu": None, "labels": {}}

        with self._lock:
            if self._encoder_cache is not None and self._encoder_cache_bin == ffmpeg_bin:
                return dict(self._encoder_cache)

        compiled_list = ""
        try:
            res = subprocess.run(
                [ffmpeg_bin, "-hide_banner", "-encoders"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=5,
            )
            compiled_list = res.stdout or ""
        except Exception:
            compiled_list = ""

        available: List[str] = []
        for enc in GPU_ENCODER_ORDER:
            if enc not in compiled_list:
                continue
            pix_fmt = ENCODER_SPECS[enc]["pix_fmt"]
            try:
                probe = subprocess.run(
                    [
                        ffmpeg_bin,
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-f",
                        "lavfi",
                        "-i",
                        "color=c=black:s=256x256:r=30",
                        "-frames:v",
                        "1",
                        "-pix_fmt",
                        pix_fmt,
                        "-c:v",
                        enc,
                        "-f",
                        "null",
                        "-",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                if probe.returncode == 0:
                    available.append(enc)
            except Exception:
                continue

        if "libx264" in compiled_list or not available:
            available.append("libx264")

        preferred_gpu = next((enc for enc in GPU_ENCODER_ORDER if enc in available), None)
        result = {
            "available": available,
            "preferred_gpu": preferred_gpu,
            "labels": {enc: ENCODER_SPECS[enc]["label"] for enc in available if enc in ENCODER_SPECS},
        }
        with self._lock:
            self._encoder_cache_bin = ffmpeg_bin
            self._encoder_cache = dict(result)
        return result

    def _resolve_video_encoder(self, requested: VideoEncoder) -> str:
        """Resolve requested encoder option into a concrete working FFmpeg encoder."""
        if requested == VideoEncoder.CPU:
            return "libx264"
        info = self.detect_available_encoders()
        available = info.get("available", [])
        if requested == VideoEncoder.AUTO:
            return info.get("preferred_gpu") or "libx264"
        if requested.value in available:
            return requested.value
        label = ENCODER_SPECS.get(requested.value, {}).get("label", requested.value)
        raise ValueError(
            f"Bộ mã hóa {label} không khả dụng trên máy này. "
            "Hãy chọn 'Tự động (Ưu tiên GPU)' hoặc 'CPU (libx264)'."
        )

    def get_current_job(self) -> RenderJob:
        with self._lock:
            return self._current_job.model_copy(deep=True)

    def _append_log(self, message: str) -> None:
        line = message.strip()
        if not line:
            return
        with self._lock:
            self._current_job.logs.append(line)
            if len(self._current_job.logs) > 100:
                self._current_job.logs = self._current_job.logs[-100:]

    @staticmethod
    def _detect_drawtext_font() -> Optional[str]:
        candidates = [
            Path("C:/Windows/Fonts/segoeui.ttf"),
            Path("C:/Windows/Fonts/arial.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
        ]
        for font_path in candidates:
            if font_path.is_file():
                return str(font_path).replace("\\", "/").replace(":", "\\:")
        return None

    @staticmethod
    def _escape_drawtext(text: str) -> str:
        return (
            text.replace("\\", "\\\\")
            .replace("'", "\\'")
            .replace(":", "\\:")
            .replace("%", "\\%")
        )

    @staticmethod
    def _resolve_canvas_size(aspect_ratio: AspectRatio, resolution: ExportResolution) -> tuple[int, int]:
        height_map = {
            ExportResolution.RES_720P: 720,
            ExportResolution.ORIGINAL: 1080,
            ExportResolution.RES_1080P: 1080,
            ExportResolution.RES_1440P: 1440,
        }
        base = height_map.get(resolution, 1080)
        if aspect_ratio == AspectRatio.RATIO_9_16:
            return (base, int(round(base * 16 / 9 / 2) * 2))
        if aspect_ratio == AspectRatio.RATIO_1_1:
            return (base, base)
        return (int(round(base * 16 / 9 / 2) * 2), base)

    @staticmethod
    def _probe_has_audio(path: Path, ffmpeg_bin: str) -> bool:
        """Return True if the media file contains at least one audio stream."""
        try:
            res = subprocess.run(
                [ffmpeg_bin, "-hide_banner", "-i", str(path)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=8,
            )
            return bool(re.search(r"Stream #\d+:\d+.*Audio:", res.stderr or ""))
        except Exception:
            return False

    @staticmethod
    def _append_audio_track_filters(
        clips: list,
        start_inp_idx: int,
        track_vol: float,
        auto_fit: bool,
        target_dur: float,
        label_prefix: str,
        input_args: List[str],
        filter_parts: List[str],
    ) -> Optional[str]:
        """Append FFmpeg input/filter nodes for an audio track and return its output label."""
        if not clips or track_vol <= 0.001:
            return None

        elapsed = 0.0
        n_clips = len(clips)
        for idx, ac in enumerate(clips):
            inp_idx = start_inp_idx + idx
            aud_path = safe_resolve_under(MUSIC_DIR, ac.media_id)

            eff_dur = ac.duration
            if idx == n_clips - 1 and auto_fit and (elapsed + eff_dur) < target_dur:
                eff_dur = max(eff_dur, target_dur - elapsed)
            elapsed += eff_dur

            raw_needed = ac.trim_start + (eff_dur * ac.speed)
            if ac.source_duration > 0 and raw_needed > ac.source_duration:
                a_loops = int(raw_needed // ac.source_duration) + 2
                input_args.extend(["-stream_loop", str(a_loops), "-i", str(aud_path.resolve())])
            else:
                input_args.extend(["-i", str(aud_path.resolve())])

            achain = [
                f"[{inp_idx}:a]atrim=start={ac.trim_start:.3f}:duration={raw_needed:.3f},asetpts=PTS-STARTPTS"
            ]
            if abs(ac.speed - 1.0) > 0.001:
                achain.append(f"atempo={ac.speed:.4f}")
            eff_vol = ac.volume * track_vol
            if abs(eff_vol - 1.0) > 0.001:
                achain.append(f"volume={eff_vol:.3f}")
            if ac.fade_in > 0.01:
                achain.append(f"afade=t=in:st=0:d={min(ac.fade_in, eff_dur):.3f}")
            if ac.fade_out > 0.01 and eff_dur > ac.fade_out:
                achain.append(f"afade=t=out:st={max(0.0, eff_dur - ac.fade_out):.3f}:d={ac.fade_out:.3f}")
            achain.append("aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo")
            filter_parts.append(",".join(achain) + f"[{label_prefix}{idx}]")

        if n_clips == 1:
            return f"[{label_prefix}0]"
        joined = "".join(f"[{label_prefix}{idx}]" for idx in range(n_clips))
        cat_label = f"[{label_prefix}_cat]"
        filter_parts.append(f"{joined}concat=n={n_clips}:v=0:a=1{cat_label}")
        return cat_label

    @staticmethod
    def _can_copy_video_stream(project: TimelineProject) -> bool:
        """Return True when the video stream can be copied untouched (-c:v copy)."""
        if project.video_mode != VideoMode.COPY:
            return False
        if project.visual_track_volume > 0.001:
            return False
        if len(project.visual_clips) != 1 or len(project.text_clips) > 0:
            return False
        if project.aspect_ratio != AspectRatio.RATIO_16_9 or project.resolution != ExportResolution.ORIGINAL:
            return False
        vc = project.visual_clips[0]
        if vc.media_type != "video":
            return False
        if (
            vc.trim_start > 0.001
            or abs(vc.speed - 1.0) > 0.001
            or vc.flip_h
            or abs(vc.scale - 1.0) > 0.001
            or (vc.filter_preset and vc.filter_preset != "none")
            or abs(vc.brightness) > 0.001
            or abs(vc.contrast - 1.0) > 0.001
            or abs(vc.saturation - 1.0) > 0.001
            or vc.fade_in > 0.001
            or vc.fade_out > 0.001
        ):
            return False
        return True

    @staticmethod
    def _can_use_timeline_stream_copy(project: TimelineProject) -> bool:
        if not RenderService._can_copy_video_stream(project):
            return False
        if abs(project.audio_track_volume - 1.0) > 0.001:
            return False
        if len(project.audio2_clips) > 0 or len(project.audio_clips) == 0:
            return False
        for ac in project.audio_clips:
            if (
                ac.trim_start > 0.001
                or abs(ac.volume - 1.0) > 0.001
                or abs(ac.speed - 1.0) > 0.001
                or ac.fade_in > 0.001
                or ac.fade_out > 0.001
                or (ac.source_duration > 0 and abs(ac.duration - ac.source_duration) > 0.12)
            ):
                return False
        return True

    def start_timeline_render(self, project: TimelineProject) -> RenderJob:
        """Validate CapCut timeline project and launch FFmpeg NLE background render."""
        ensure_directories()
        ffmpeg_bin = detect_ffmpeg_binary()
        if not ffmpeg_bin:
            raise RuntimeError(
                "Không tìm thấy FFmpeg trên hệ thống. Vui lòng cài đặt FFmpeg hoặc `pip install imageio-ffmpeg`."
            )

        with self._lock:
            if self._current_job.status == RenderStatus.RUNNING:
                raise RuntimeError("Đang có một tiến trình xuất video khác đang chạy. Vui lòng chờ hoặc hủy trước.")

        if not project.visual_clips:
            raise ValueError("Track hình ảnh (V1) đang trống. Hãy thêm ít nhất 1 video hoặc ảnh tĩnh.")

        total_audio_dur = sum(c.duration for c in project.audio_clips)
        total_audio2_dur = sum(c.duration for c in project.audio2_clips)
        total_visual_dur = sum(c.duration for c in project.visual_clips)
        target_dur = (
            total_audio_dur
            if project.audio_clips
            else (total_audio2_dur if project.audio2_clips else total_visual_dur)
        )

        if target_dur <= 0:
            raise ValueError("Tổng thời lượng timeline phải lớn hơn 0.")

        for vc in project.visual_clips:
            base_dir = VIDEO_DIR if vc.media_type == "video" else IMAGE_DIR
            p = safe_resolve_under(base_dir, vc.media_id)
            if not p.is_file():
                raise ValueError(f"Không tìm thấy tệp hình ảnh '{vc.media_id}'.")

        for ac in [*project.audio_clips, *project.audio2_clips]:
            p = safe_resolve_under(MUSIC_DIR, ac.media_id)
            if not p.is_file():
                raise ValueError(f"Không tìm thấy tệp âm thanh '{ac.media_id}'.")

        clean_output_name = sanitize_filename(project.output_filename)
        if not clean_output_name.lower().endswith(".mp4"):
            clean_output_name += ".mp4"

        if clean_output_name == DEFAULT_OUTPUT_FILENAME:
            chapters_name = DEFAULT_CHAPTERS_FILENAME
        else:
            chapters_name = f"{Path(clean_output_name).stem}_timestamps.txt"

        chapter_lines: List[str] = []
        cursor = 0.0
        for ac in project.audio_clips:
            ts = format_youtube_chapter(cursor, target_dur)
            chapter_lines.append(f"{ts} - {ac.title}")
            cursor += ac.duration
        chapters_text = "\n".join(chapter_lines)

        copy_video_only = self._can_copy_video_stream(project)
        use_fast_copy = self._can_use_timeline_stream_copy(project)
        resolved_encoder = "copy" if copy_video_only else self._resolve_video_encoder(project.video_encoder)
        loop_count = 0
        if copy_video_only:
            vc = project.visual_clips[0]
            if vc.source_duration > 0:
                loop_count = int(target_dur // vc.source_duration) + 2

        first_vis = project.visual_clips[0]
        bg_type = BackgroundType.IMAGE if first_vis.media_type == "image" else BackgroundType.VIDEO
        job_id = uuid.uuid4().hex[:8]

        new_job = RenderJob(
            job_id=job_id,
            status=RenderStatus.RUNNING,
            progress_percent=0.0,
            processed_seconds=0.0,
            total_seconds=round(target_dur, 3),
            processed_hms="00:00:00",
            total_hms=format_time_hms(target_dur),
            speed_x=0.0,
            eta_display="Đang khởi tạo...",
            elapsed_seconds=0.0,
            elapsed_display="0s",
            loop_count=loop_count,
            track_count=len(project.audio_clips),
            background_type=bg_type,
            background_filename=first_vis.title,
            video_filename=first_vis.title,
            output_filename=clean_output_name,
            chapters_filename=chapters_name,
            video_mode=VideoMode.COPY if copy_video_only else VideoMode.REENCODE,
            video_encoder=resolved_encoder,
            audio_bitrate=project.audio_bitrate,
            started_at=datetime.now(),
            logs=[
                f"[{datetime.now().strftime('%H:%M:%S')}] Khởi tạo CapCut Timeline Job #{job_id}: "
                f"{len(project.visual_clips)} visual clip, {len(project.audio_clips)} audio clip, "
                f"{len(project.text_clips)} text overlay ({format_time_hms(target_dur)})."
            ],
        )

        with self._lock:
            self._current_job = new_job
            self._cancel_requested = False
            self._active_process = None

        worker = threading.Thread(
            target=self._run_timeline_worker,
            args=(
                ffmpeg_bin,
                project,
                target_dur,
                chapters_text,
                clean_output_name,
                chapters_name,
                use_fast_copy,
                copy_video_only,
                loop_count,
                resolved_encoder,
            ),
            daemon=True,
        )
        worker.start()

        return self.get_current_job()

    def _run_timeline_worker(
        self,
        ffmpeg_bin: str,
        project: TimelineProject,
        target_dur: float,
        chapters_text: str,
        output_filename: str,
        chapters_filename: str,
        use_fast_copy: bool,
        copy_video_only: bool,
        loop_count: int,
        resolved_encoder: str,
    ) -> None:
        job_id = self._current_job.job_id
        concat_list_file = OUTPUT_DIR / f"audio_concat_{job_id}.txt"
        filter_script_file = OUTPUT_DIR / f"filter_script_{job_id}.txt"
        output_path = OUTPUT_DIR / output_filename
        chapters_path = OUTPUT_DIR / chapters_filename

        try:
            if chapters_text.strip():
                chapters_path.write_text(chapters_text + "\n", encoding="utf-8")
                self._append_log(f"Đã xuất file YouTube Chapters: {chapters_filename}")

            if use_fast_copy:
                vc = project.visual_clips[0]
                video_path = safe_resolve_under(VIDEO_DIR, vc.media_id)
                with open(concat_list_file, "w", encoding="utf-8") as f:
                    for ac in project.audio_clips:
                        track_path = safe_resolve_under(MUSIC_DIR, ac.media_id)
                        escaped = str(track_path.resolve()).replace("'", "'\\''")
                        f.write(f"file '{escaped}'\n")

                cmd = [
                    ffmpeg_bin,
                    "-y",
                    "-stream_loop", str(loop_count),
                    "-i", str(video_path.resolve()),
                    "-f", "concat",
                    "-safe", "0",
                    "-i", str(concat_list_file.resolve()),
                    "-t", f"{target_dur:.3f}",
                    "-map", "0:v:0",
                    "-map", "1:a:0",
                    "-c:v", "copy",
                    "-c:a", "aac",
                    "-b:a", project.audio_bitrate,
                    "-movflags", "+faststart",
                    str(output_path.resolve()),
                ]
                self._append_log("Chế độ: Stream Copy Fast-Path (Giữ gốc 100%)")
            elif copy_video_only:
                vc = project.visual_clips[0]
                video_path = safe_resolve_under(VIDEO_DIR, vc.media_id)
                input_args: List[str] = ["-stream_loop", str(loop_count), "-i", str(video_path.resolve())]
                filter_parts: List[str] = []

                last_a_label = self._append_audio_track_filters(
                    clips=project.audio_clips,
                    start_inp_idx=1,
                    track_vol=project.audio_track_volume,
                    auto_fit=False,
                    target_dur=target_dur,
                    label_prefix="a",
                    input_args=input_args,
                    filter_parts=filter_parts,
                )
                aud1_inp_count = len(project.audio_clips) if (project.audio_clips and project.audio_track_volume > 0.001) else 0
                last_a2_label = self._append_audio_track_filters(
                    clips=project.audio2_clips,
                    start_inp_idx=1 + aud1_inp_count,
                    track_vol=project.audio2_track_volume,
                    auto_fit=project.auto_fit_audio2,
                    target_dur=target_dur,
                    label_prefix="b",
                    input_args=input_args,
                    filter_parts=filter_parts,
                )

                map_args = ["-map", "0:v:0"]
                audio_encode_args: List[str] = []
                mix_inputs = [lbl for lbl in (last_a_label, last_a2_label) if lbl]
                if len(mix_inputs) == 1:
                    map_args.extend(["-map", mix_inputs[0]])
                    audio_encode_args = ["-c:a", "aac", "-b:a", project.audio_bitrate]
                elif len(mix_inputs) >= 2:
                    filter_parts.append(
                        f"{''.join(mix_inputs)}amix=inputs={len(mix_inputs)}:duration=longest:dropout_transition=0:normalize=0[a_mix]"
                    )
                    map_args.extend(["-map", "[a_mix]"])
                    audio_encode_args = ["-c:a", "aac", "-b:a", project.audio_bitrate]

                fc_args: List[str] = []
                if filter_parts:
                    filter_graph_str = ";\n".join(filter_parts)
                    if len(filter_graph_str) < 16000:
                        fc_args = ["-filter_complex", filter_graph_str]
                    else:
                        filter_script_file.write_text(filter_graph_str, encoding="utf-8")
                        fc_args = self._filter_complex_file_args(ffmpeg_bin, filter_script_file)

                cmd = [
                    ffmpeg_bin,
                    "-y",
                    *input_args,
                    *fc_args,
                    *map_args,
                    "-t", f"{target_dur:.3f}",
                    "-c:v", "copy",
                    *audio_encode_args,
                    "-movflags", "+faststart",
                    str(output_path.resolve()),
                ]
                self._append_log(
                    f"Chế độ Hybrid Fast-Path (-c:v copy giữ gốc hình + Trộn Audio): AAC {project.audio_bitrate}"
                )
            else:
                width, height = self._resolve_canvas_size(project.aspect_ratio, project.resolution)
                input_args: List[str] = []
                filter_parts: List[str] = []

                n_vis = len(project.visual_clips)
                n_aud = len(project.audio_clips)
                visual_elapsed = 0.0
                vis_eff_durs: List[float] = []
                vis_has_audio: List[bool] = []
                vis_track_vol = project.visual_track_volume
                aud_track_vol = project.audio_track_volume
                has_animations = (
                    n_vis > 1
                    or len(project.text_clips) > 0
                    or any(vc.fade_in > 0 or vc.fade_out > 0 for vc in project.visual_clips)
                )

                for i, vc in enumerate(project.visual_clips):
                    is_last = i == n_vis - 1
                    eff_dur = vc.duration
                    if is_last and project.auto_fit_visual and n_aud > 0 and (visual_elapsed + eff_dur) < target_dur:
                        eff_dur = max(eff_dur, target_dur - visual_elapsed)
                    visual_elapsed += eff_dur
                    vis_eff_durs.append(eff_dur)

                    if vc.media_type == "image":
                        img_path = safe_resolve_under(IMAGE_DIR, vc.media_id)
                        in_fps = project.fps if has_animations else 2
                        input_args.extend(["-loop", "1", "-framerate", str(in_fps), "-t", f"{eff_dur:.3f}", "-i", str(img_path.resolve())])
                        vis_has_audio.append(False)
                        chain = [
                            f"[{i}:v]trim=duration={eff_dur:.3f},setpts=PTS-STARTPTS"
                        ]
                    else:
                        vid_path = safe_resolve_under(VIDEO_DIR, vc.media_id)
                        raw_needed = vc.trim_start + (eff_dur * vc.speed)
                        if vc.source_duration > 0 and raw_needed > vc.source_duration:
                            v_loops = int(raw_needed // vc.source_duration) + 2
                            input_args.extend(["-stream_loop", str(v_loops), "-i", str(vid_path.resolve())])
                        else:
                            input_args.extend(["-i", str(vid_path.resolve())])
                        vis_has_audio.append(
                            vis_track_vol > 0.001 and self._probe_has_audio(vid_path, ffmpeg_bin)
                        )
                        chain = [
                            f"[{i}:v]trim=start={vc.trim_start:.3f}:duration={eff_dur * vc.speed:.3f},setpts=(PTS-STARTPTS)/{vc.speed:.4f}"
                        ]

                    if vc.fit_mode == "cover":
                        chain.append(f"scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height}")
                    else:
                        chain.append(f"scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black")

                    if abs(vc.scale - 1.0) > 0.01:
                        sw = max(2, int(round(width * vc.scale / 2) * 2))
                        sh = max(2, int(round(height * vc.scale / 2) * 2))
                        if vc.scale > 1.0:
                            chain.append(f"scale={sw}:{sh},crop={width}:{height}:(iw-{width})/2:(ih-{height})/2")
                        else:
                            chain.append(f"scale={sw}:{sh},pad={width}:{height}:({width}-iw)/2:({height}-ih)/2:black")

                    if vc.flip_h:
                        chain.append("hflip")

                    enc_spec = ENCODER_SPECS.get(resolved_encoder, ENCODER_SPECS["libx264"])
                    chain.append(f"setsar=1,fps={project.fps},format={enc_spec['pix_fmt']}")

                    preset_filter_map = {
                        "warm": "eq=saturation=1.18:brightness=0.03,colorbalance=rs=0.08:bs=-0.06",
                        "cinematic": "eq=contrast=1.15:saturation=0.88,colorbalance=bs=0.08:rs=-0.04",
                        "lofi": "eq=contrast=0.92:saturation=0.78:brightness=0.02",
                        "bw": "eq=saturation=0.0:contrast=1.12",
                        "vivid": "eq=saturation=1.42:contrast=1.12",
                    }
                    if vc.filter_preset in preset_filter_map:
                        chain.append(preset_filter_map[vc.filter_preset])

                    if abs(vc.brightness) > 0.001 or abs(vc.contrast - 1.0) > 0.001 or abs(vc.saturation - 1.0) > 0.001:
                        chain.append(f"eq=brightness={vc.brightness:.3f}:contrast={vc.contrast:.3f}:saturation={vc.saturation:.3f}")
                    if vc.fade_in > 0.01:
                        chain.append(f"fade=t=in:st=0:d={min(vc.fade_in, eff_dur):.3f}")
                    if vc.fade_out > 0.01 and eff_dur > vc.fade_out:
                        chain.append(f"fade=t=out:st={max(0.0, eff_dur - vc.fade_out):.3f}:d={vc.fade_out:.3f}")

                    filter_parts.append(",".join(chain) + f"[v{i}]")

                if n_vis == 1:
                    last_v_label = "[v0]"
                else:
                    vis_inputs = "".join(f"[v{i}]" for i in range(n_vis))
                    filter_parts.append(f"{vis_inputs}concat=n={n_vis}:v=1:a=0[v_cat]")
                    last_v_label = "[v_cat]"

                font_opt = self._detect_drawtext_font()
                for t_idx, tc in enumerate(project.text_clips):
                    next_label = f"[vt{t_idx}]"
                    escaped_txt = self._escape_drawtext(tc.text)
                    scaled_font = max(14, int(round(tc.font_size * (height / 1080.0))))
                    if tc.x_pct is not None and tc.y_pct is not None:
                        x_expr = f"(w-text_w)*{tc.x_pct / 100.0:.4f}"
                        y_expr = f"(h-text_h)*{tc.y_pct / 100.0:.4f}"
                    else:
                        x_expr = "(w-text_w)/2"
                        y_expr = "56" if tc.position == "top" else ("(h-text_h)/2" if tc.position == "center" else "h-text_h-64")
                    font_part = f"fontfile='{font_opt}':" if font_opt else ""
                    box_part = f"box=1:boxcolor=black@{tc.bg_opacity:.2f}:boxborderw=14:" if tc.bg_opacity > 0.01 else "box=0:"
                    t_end = tc.start_time + tc.duration
                    dt_filter = (
                        f"{last_v_label}drawtext={font_part}text='{escaped_txt}':"
                        f"fontcolor={tc.color}:fontsize={scaled_font}:x={x_expr}:y={y_expr}:"
                        f"{box_part}enable='between(t,{tc.start_time:.3f},{t_end:.3f})'{next_label}"
                    )
                    filter_parts.append(dt_filter)
                    last_v_label = next_label

                last_a_label = self._append_audio_track_filters(
                    clips=project.audio_clips,
                    start_inp_idx=n_vis,
                    track_vol=aud_track_vol,
                    auto_fit=False,
                    target_dur=target_dur,
                    label_prefix="a",
                    input_args=input_args,
                    filter_parts=filter_parts,
                )
                aud1_inp_count = len(project.audio_clips) if (project.audio_clips and aud_track_vol > 0.001) else 0
                last_a2_label = self._append_audio_track_filters(
                    clips=project.audio2_clips,
                    start_inp_idx=n_vis + aud1_inp_count,
                    track_vol=project.audio2_track_volume,
                    auto_fit=project.auto_fit_audio2,
                    target_dur=target_dur,
                    label_prefix="b",
                    input_args=input_args,
                    filter_parts=filter_parts,
                )

                last_va_label: Optional[str] = None
                if vis_track_vol > 0.001 and any(vis_has_audio):
                    for i, vc in enumerate(project.visual_clips):
                        eff_dur = vis_eff_durs[i]
                        if vis_has_audio[i]:
                            vachain = [
                                f"[{i}:a]atrim=start={vc.trim_start:.3f}:duration={eff_dur * vc.speed:.3f},asetpts=PTS-STARTPTS"
                            ]
                            if abs(vc.speed - 1.0) > 0.001:
                                vachain.append(f"atempo={vc.speed:.4f}")
                            if abs(vis_track_vol - 1.0) > 0.001:
                                vachain.append(f"volume={vis_track_vol:.3f}")
                            if vc.fade_in > 0.01:
                                vachain.append(f"afade=t=in:st=0:d={min(vc.fade_in, eff_dur):.3f}")
                            if vc.fade_out > 0.01 and eff_dur > vc.fade_out:
                                vachain.append(f"afade=t=out:st={max(0.0, eff_dur - vc.fade_out):.3f}:d={vc.fade_out:.3f}")
                            vachain.append("aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo")
                            filter_parts.append(",".join(vachain) + f"[va{i}]")
                        else:
                            filter_parts.append(
                                f"anullsrc=channel_layout=stereo:sample_rate=44100,atrim=duration={eff_dur:.3f},asetpts=PTS-STARTPTS[va{i}]"
                            )
                    if n_vis == 1:
                        last_va_label = "[va0]"
                    else:
                        va_inputs = "".join(f"[va{i}]" for i in range(n_vis))
                        filter_parts.append(f"{va_inputs}concat=n={n_vis}:v=0:a=1[va_cat]")
                        last_va_label = "[va_cat]"

                map_args = ["-map", last_v_label]
                audio_encode_args: List[str] = []
                mix_inputs = [lbl for lbl in (last_a_label, last_a2_label, last_va_label) if lbl]
                if len(mix_inputs) == 1:
                    map_args.extend(["-map", mix_inputs[0]])
                    audio_encode_args = ["-c:a", "aac", "-b:a", project.audio_bitrate]
                elif len(mix_inputs) >= 2:
                    filter_parts.append(
                        f"{''.join(mix_inputs)}amix=inputs={len(mix_inputs)}:duration=longest:dropout_transition=0:normalize=0[a_mix]"
                    )
                    map_args.extend(["-map", "[a_mix]"])
                    audio_encode_args = ["-c:a", "aac", "-b:a", project.audio_bitrate]

                filter_graph_str = ";\n".join(filter_parts)
                if len(filter_graph_str) < 16000:
                    fc_args = ["-filter_complex", filter_graph_str]
                else:
                    filter_script_file.write_text(filter_graph_str, encoding="utf-8")
                    fc_args = self._filter_complex_file_args(ffmpeg_bin, filter_script_file)

                enc_spec = ENCODER_SPECS.get(resolved_encoder, ENCODER_SPECS["libx264"])
                cmd = [
                    ffmpeg_bin,
                    "-y",
                    *input_args,
                    *fc_args,
                    *map_args,
                    "-t", f"{target_dur:.3f}",
                    *enc_spec["args"],
                    *audio_encode_args,
                    "-movflags", "+faststart",
                    str(output_path.resolve()),
                ]
                self._append_log(
                    f"Chế độ NLE Filtergraph ({enc_spec['label']}): {width}x{height} @ {project.fps}fps | Audio: AAC {project.audio_bitrate}"
                )

            self._append_log("Đang chạy FFmpeg...")
            self._execute_ffmpeg_cmd(cmd, target_dur, output_path)

        except Exception as exc:
            with self._lock:
                self._active_process = None
                self._current_job.status = RenderStatus.FAILED
                self._current_job.finished_at = datetime.now()
                self._current_job.error_message = str(exc)
                self._current_job.logs.append(f"LỖI HỆ THỐNG: {exc}")
        finally:
            for tmp_file in (concat_list_file, filter_script_file):
                if tmp_file.exists():
                    try:
                        tmp_file.unlink()
                    except OSError:
                        pass

    def _execute_ffmpeg_cmd(self, cmd: List[str], total_dur: float, output_path: Path) -> None:
        """Execute an FFmpeg subprocess and stream progress/status into _current_job."""
        start_t = time.time()
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )

        with self._lock:
            self._active_process = proc

        buffer = ""
        while True:
            chunk = proc.stdout.read(256) if proc.stdout else ""
            if not chunk and proc.poll() is not None:
                break
            if not chunk:
                time.sleep(0.05)
                continue

            buffer += chunk
            lines = re.split(r"[\r\n]+", buffer)
            buffer = lines.pop() if lines else ""

            for line in lines:
                self._parse_ffmpeg_line(line, total_dur, start_t)

        if buffer:
            self._parse_ffmpeg_line(buffer, total_dur, start_t)

        return_code = proc.wait()
        elapsed = time.time() - start_t

        with self._lock:
            self._active_process = None
            if self._cancel_requested:
                self._current_job.status = RenderStatus.CANCELLED
                self._current_job.finished_at = datetime.now()
                self._current_job.eta_display = "Đã hủy"
                self._current_job.logs.append("Tiến trình xuất video đã bị hủy bởi người dùng.")
                if output_path.exists():
                    try:
                        output_path.unlink()
                    except OSError:
                        pass
            elif return_code == 0 and output_path.exists():
                size_bytes = output_path.stat().st_size
                self._current_job.status = RenderStatus.COMPLETED
                self._current_job.progress_percent = 100.0
                self._current_job.processed_seconds = total_dur
                self._current_job.processed_hms = format_time_hms(total_dur)
                self._current_job.elapsed_seconds = round(elapsed, 1)
                self._current_job.elapsed_display = self._format_elapsed(elapsed)
                self._current_job.eta_display = "0s"
                self._current_job.output_size_display = format_bytes(size_bytes)
                self._current_job.finished_at = datetime.now()
                self._current_job.logs.append(
                    f"Hoàn tất thành công trong {self._current_job.elapsed_display}! "
                    f"Dung lượng: {self._current_job.output_size_display}"
                )
            else:
                self._current_job.status = RenderStatus.FAILED
                self._current_job.finished_at = datetime.now()
                self._current_job.error_message = f"FFmpeg kết thúc với mã lỗi {return_code}."
                self._current_job.logs.append(f"LỖI: {self._current_job.error_message}")

    def _parse_ffmpeg_line(self, line: str, total_dur: float, start_t: float) -> None:
        text = line.strip()
        if not text:
            return

        time_match = re.search(r"time=(\d+):(\d+):(\d+\.?\d*)", text)
        speed_match = re.search(r"speed=\s*([\d.]+)x", text)

        if time_match or speed_match:
            now = time.time()
            elapsed = now - start_t
            with self._lock:
                if time_match:
                    h = int(time_match.group(1))
                    m = int(time_match.group(2))
                    s = float(time_match.group(3))
                    cur_sec = h * 3600 + m * 60 + s
                    self._current_job.processed_seconds = round(cur_sec, 2)
                    self._current_job.processed_hms = format_time_hms(cur_sec)
                    if total_dur > 0:
                        pct = min(99.9, max(0.0, (cur_sec / total_dur) * 100.0))
                        self._current_job.progress_percent = round(pct, 1)

                if speed_match:
                    try:
                        self._current_job.speed_x = round(float(speed_match.group(1)), 1)
                    except ValueError:
                        pass

                self._current_job.elapsed_seconds = round(elapsed, 1)
                self._current_job.elapsed_display = self._format_elapsed(elapsed)

                spd = self._current_job.speed_x
                cur = self._current_job.processed_seconds
                if spd > 0.05 and cur < total_dur:
                    rem = (total_dur - cur) / spd
                    self._current_job.eta_display = self._format_elapsed(rem)
                elif cur >= total_dur:
                    self._current_job.eta_display = "Đang hoàn tất..."
        else:
            # Keep meaningful FFmpeg status/error lines in console logs
            if any(k in text.lower() for k in ("error", "invalid", "stream #", "output #", "duration", "muxing")):
                self._append_log(text)

    @staticmethod
    def _format_elapsed(seconds: float) -> str:
        s = max(0, int(seconds))
        if s < 60:
            return f"{s}s"
        m = s // 60
        rem = s % 60
        if m < 60:
            return f"{m}m {rem:02d}s"
        h = m // 60
        m = m % 60
        return f"{h}h {m:02d}m"

    def cancel_render(self) -> RenderJob:
        """Terminate the running FFmpeg subprocess if one is active."""
        with self._lock:
            if self._current_job.status != RenderStatus.RUNNING or self._active_process is None:
                return self._current_job.model_copy(deep=True)
            self._cancel_requested = True
            proc = self._active_process

        try:
            proc.terminate()
        except Exception:
            pass

        return self.get_current_job()

    def list_outputs(self) -> List[OutputFileItem]:
        """List generated MP4 videos and chapter text files from output/ (and root legacy outputs)."""
        ensure_directories()
        ffmpeg_bin = detect_ffmpeg_binary()
        items: List[OutputFileItem] = []

        candidates: List[tuple[Path, str]] = []
        for path in OUTPUT_DIR.iterdir():
            if path.is_file() and path.suffix.lower() in {".mp4", ".txt"} and not path.name.startswith("audio_concat_"):
                candidates.append((path, path.name))

        # Include legacy root CLI outputs if present
        for legacy_name in (DEFAULT_OUTPUT_FILENAME, DEFAULT_CHAPTERS_FILENAME):
            legacy_path = BASE_DIR / legacy_name
            if legacy_path.is_file() and not (OUTPUT_DIR / legacy_name).exists():
                candidates.append((legacy_path, f"root/{legacy_name}"))

        candidates.sort(key=lambda pair: pair[0].stat().st_mtime, reverse=True)

        for path, rel_id in candidates:
            stat = path.stat()
            is_video = path.suffix.lower() == ".mp4"
            duration_hms = None
            if is_video and ffmpeg_bin:
                dur, _, _ = media_service.probe_media(path, ffmpeg_bin)
                if dur > 0:
                    duration_hms = format_time_hms(dur)

            encoded = urllib.parse.quote(rel_id, safe="")
            items.append(
                OutputFileItem(
                    filename=path.name,
                    relative_path=rel_id,
                    file_type="video" if is_video else "chapters",
                    size_bytes=stat.st_size,
                    size_display=format_bytes(stat.st_size),
                    modified_at=datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
                    duration_hms=duration_hms,
                    download_url=f"/api/render/outputs/download?file_id={encoded}",
                    preview_url=f"/api/render/outputs/stream?file_id={encoded}" if is_video else None,
                )
            )
        return items

    def resolve_output_path(self, file_id: str) -> Path:
        """Resolve an output file safely from OUTPUT_DIR or legacy root outputs."""
        if file_id.startswith("root/"):
            name = file_id.removeprefix("root/")
            if name not in {DEFAULT_OUTPUT_FILENAME, DEFAULT_CHAPTERS_FILENAME}:
                raise ValueError("Truy cập tệp không hợp lệ.")
            path = (BASE_DIR / name).resolve()
        else:
            path = safe_resolve_under(OUTPUT_DIR, file_id)

        if not path.is_file():
            raise FileNotFoundError("Không tìm thấy tệp kết quả.")
        return path

    def delete_output(self, file_id: str) -> str:
        """Delete an output file safely."""
        path = self.resolve_output_path(file_id)
        name = path.name
        path.unlink()
        return name


render_service = RenderService()
