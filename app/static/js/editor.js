/**
 * VibeCut Studio — CapCut-style Web NLE Engine
 * Undo/Redo, multi-track timeline (T, V1, A1) with edge-trimming & drag-reorder,
 * draggable canvas text overlays, filter presets, waveforms, and FFmpeg SSE export.
 */

(function () {
  "use strict";

  const STORAGE_KEY = "vibecut_studio_project_v2";
  const FILTER_PRESETS = [
    { id: "none", name: "Gốc (Original)", css: "", swatch: "from-slate-600 to-slate-800" },
    { id: "warm", name: "Warm Sunset", css: "saturate(1.18) brightness(1.03) sepia(0.16)", swatch: "from-amber-400 to-orange-600" },
    { id: "cinematic", name: "Cinematic Teal", css: "contrast(1.15) saturate(0.88) hue-rotate(-8deg)", swatch: "from-cyan-500 to-slate-800" },
    { id: "lofi", name: "Lo-fi Vintage", css: "contrast(0.92) saturate(0.78) brightness(1.02) sepia(0.22)", swatch: "from-purple-400 to-amber-700" },
    { id: "bw", name: "B&W Noir", css: "grayscale(1) contrast(1.12)", swatch: "from-zinc-300 to-zinc-800" },
    { id: "vivid", name: "Vivid Pop", css: "saturate(1.42) contrast(1.12)", swatch: "from-pink-500 to-indigo-500" },
  ];

  const libDataEl = document.getElementById("initial-library-data");
  const jobDataEl = document.getElementById("initial-job-data");
  const extsDataEl = document.getElementById("editor-exts-data");
  if (!libDataEl) return;

  let library = JSON.parse(libDataEl.textContent || "{}");
  let initialJob = jobDataEl ? JSON.parse(jobDataEl.textContent || "{}") : {};
  const mediaExts = extsDataEl ? JSON.parse(extsDataEl.textContent || "{}") : {};

  // --- Toast & Clipboard Helpers ---
  window.showToast = function (message, type = "info") {
    const container = document.getElementById("toast-container");
    if (!container) return;

    const colors = {
      success: "border-emerald-500/40 bg-emerald-950/90 text-emerald-100",
      error: "border-rose-500/40 bg-rose-950/90 text-rose-100",
      warning: "border-amber-500/40 bg-amber-950/90 text-amber-100",
      info: "border-indigo-500/40 bg-indigo-950/90 text-indigo-100",
    };

    const toast = document.createElement("div");
    toast.className =
      "pointer-events-auto flex items-center gap-3 rounded-xl border px-4 py-3 text-sm shadow-2xl backdrop-blur-md transition-all duration-300 " +
      (colors[type] || colors.info);
    toast.innerHTML = `<span class="flex-1">${escapeHtml(message)}</span>`;
    container.appendChild(toast);

    setTimeout(() => {
      toast.classList.add("opacity-0", "translate-y-2");
      setTimeout(() => toast.remove(), 300);
    }, 3500);
  };

  window.copyTextToClipboard = async function (text, successMsg = "Đã sao chép vào clipboard!") {
    try {
      await navigator.clipboard.writeText(text);
      window.showToast(successMsg, "success");
    } catch {
      window.showToast("Không thể sao chép tự động. Hãy bôi đen và Ctrl+C.", "warning");
    }
  };

  // --- Utilities ---
  function uid(prefix = "clip") {
    return `${prefix}_${Math.random().toString(36).slice(2, 9)}`;
  }

  function cloneObj(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function escapeHtml(str) {
    return String(str)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function fmtTimecode(sec, withTenths = true) {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const whole = Math.floor(rem);
    const tenths = Math.floor((rem - whole) * 10);
    const base = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(whole).padStart(2, "0")}`;
    return withTenths ? `${base}.${tenths}` : base;
  }

  function fmtChapterTs(sec, totalDur) {
    const s = Math.max(0, Math.round(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (totalDur >= 3600) {
      return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
    }
    return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }

  function formatBytesJS(bytes) {
    if (!bytes || bytes <= 0) return "0 B";
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb.toFixed(1)} KB`;
    const mb = kb / 1024;
    if (mb < 1024) return `${mb.toFixed(2)} MB`;
    return `${(mb / 1024).toFixed(2)} GB`;
  }

  // --- Editor State + History ---
  let project = loadOrCreateProject();
  let historyStack = [];
  let redoStack = [];
  let activeBinTab = "media"; // media | audio | text | filters | upload
  let activeMediaSub = "video"; // video | image
  let binSearchQuery = "";
  let selectedRef = null; // { track: "visual" | "audio" | "text", id: string }
  let playhead = 0;
  let isPlaying = false;
  let isMuted = false;
  let pxPerSec = 8;
  let rafId = null;
  let lastFrameTs = 0;
  let activeEventSource = null;

  // --- DOM Refs ---
  const projectNameInput = document.getElementById("project-name-input");
  const topTotalDuration = document.getElementById("top-total-duration");
  const binHeaderBar = document.getElementById("bin-header-bar");
  const binMediaSubtabs = document.getElementById("bin-media-subtabs");
  const binSearchWrap = document.getElementById("bin-search-wrap");
  const binSearchInput = document.getElementById("bin-search-input");
  const binContent = document.getElementById("bin-content");

  const previewContainer = document.getElementById("preview-container");
  const previewStageBox = document.getElementById("preview-stage-box");
  const previewVideo = document.getElementById("preview-video");
  const previewImage = document.getElementById("preview-image");
  const previewEmptyState = document.getElementById("preview-empty-state");
  const canvasCenterGuide = document.getElementById("canvas-center-guide");
  const previewTextLayer = document.getElementById("preview-text-layer");
  const previewAudio = document.getElementById("preview-audio");
  const previewAudio2 = document.getElementById("preview-audio-2");

  const transportCurrent = document.getElementById("transport-current");
  const transportTotal = document.getElementById("transport-total");
  const btnPlayPause = document.getElementById("btn-play-pause");
  const btnSeekStart = document.getElementById("btn-seek-start");
  const btnSeekEnd = document.getElementById("btn-seek-end");
  const btnStepBack = document.getElementById("btn-step-back");
  const btnStepFwd = document.getElementById("btn-step-fwd");
  const btnToggleMute = document.getElementById("btn-toggle-mute");
  const muteIcon = document.getElementById("mute-icon");
  const btnFullscreenPreview = document.getElementById("btn-fullscreen-preview");
  const activeNowPlaying = document.getElementById("active-now-playing");

  const inspectorTitle = document.getElementById("inspector-title");
  const inspectorBody = document.getElementById("inspector-body");
  const btnDeselectClip = document.getElementById("btn-deselect-clip");

  const btnUndo = document.getElementById("btn-undo");
  const btnRedo = document.getElementById("btn-redo");
  const chkAutoFitVisual = document.getElementById("chk-auto-fit-visual");
  const chkAutoFitAudio2 = document.getElementById("chk-auto-fit-audio2");
  const timelineZoom = document.getElementById("timeline-zoom");
  const timelineZoomLabel = document.getElementById("timeline-zoom-label");
  const timelineScroll = document.getElementById("timeline-scroll");
  const timelineCanvas = document.getElementById("timeline-canvas");
  const timelineRuler = document.getElementById("timeline-ruler");
  const trackTextEl = document.getElementById("track-text");
  const trackVisualEl = document.getElementById("track-visual");
  const trackAudioEl = document.getElementById("track-audio");
  const trackAudio2El = document.getElementById("track-audio2");
  const trackVolVisual = document.getElementById("track-vol-visual");
  const trackVolVisualLabel = document.getElementById("track-vol-visual-label");
  const btnTrackMuteVisual = document.getElementById("btn-track-mute-visual");
  const iconTrackMuteVisual = document.getElementById("icon-track-mute-visual");
  const trackVolAudio = document.getElementById("track-vol-audio");
  const trackVolAudioLabel = document.getElementById("track-vol-audio-label");
  const btnTrackMuteAudio = document.getElementById("btn-track-mute-audio");
  const iconTrackMuteAudio = document.getElementById("icon-track-mute-audio");
  const trackVolAudio2 = document.getElementById("track-vol-audio2");
  const trackVolAudio2Label = document.getElementById("track-vol-audio2-label");
  const btnTrackMuteAudio2 = document.getElementById("btn-track-mute-audio2");
  const iconTrackMuteAudio2 = document.getElementById("icon-track-mute-audio2");
  const timelinePlayhead = document.getElementById("timeline-playhead");
  const playheadHandle = document.getElementById("playhead-handle");

  function defaultProject() {
    return {
      name: "Dự án Mới",
      aspect_ratio: "16:9",
      resolution: "original",
      fps: 30,
      auto_fit_visual: true,
      auto_fit_audio2: true,
      visual_clips: [],
      audio_clips: [],
      audio2_clips: [],
      text_clips: [],
      video_mode: "copy",
      video_encoder: "auto",
      visual_track_volume: 0.0,
      audio_track_volume: 1.0,
      audio2_track_volume: 1.0,
      audio_bitrate: "320k",
      output_filename: "final_playlist_video.mp4",
    };
  }

  function reconcileProjectWithLibrary(targetProj) {
    if (!targetProj || typeof targetProj !== "object") return false;
    const videoIds = new Set((library.video_assets || []).map((v) => v.id));
    const imageIds = new Set((library.image_assets || []).map((img) => img.id));
    const audioIds = new Set((library.audio_tracks || []).map((t) => t.id));

    const prevVisLen = Array.isArray(targetProj.visual_clips) ? targetProj.visual_clips.length : 0;
    const prevAudLen = Array.isArray(targetProj.audio_clips) ? targetProj.audio_clips.length : 0;
    const prevAud2Len = Array.isArray(targetProj.audio2_clips) ? targetProj.audio2_clips.length : 0;

    targetProj.visual_clips = (targetProj.visual_clips || []).filter((vc) => {
      if (!vc) return false;
      return vc.media_type === "image" ? imageIds.has(vc.media_id) : videoIds.has(vc.media_id);
    });
    targetProj.audio_clips = (targetProj.audio_clips || []).filter((ac) => ac && audioIds.has(ac.media_id));
    targetProj.audio2_clips = (targetProj.audio2_clips || []).filter((ac) => ac && audioIds.has(ac.media_id));

    return (
      targetProj.visual_clips.length !== prevVisLen ||
      targetProj.audio_clips.length !== prevAudLen ||
      targetProj.audio2_clips.length !== prevAud2Len
    );
  }

  function loadOrCreateProject() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          const proj = { ...defaultProject(), ...parsed };
          if (reconcileProjectWithLibrary(proj)) {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(proj));
          }
          return proj;
        }
      }
    } catch {
      // ignore invalid storage
    }
    const proj = defaultProject();
    if ((library.video_assets?.length || library.image_assets?.length) && library.audio_tracks?.length) {
      populateFromLibrary(proj);
    }
    return proj;
  }

  function saveProject() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(project));
    } catch {
      // ignore quota
    }
  }

  function pushHistory() {
    historyStack.push(cloneObj(project));
    if (historyStack.length > 40) historyStack.shift();
    redoStack = [];
    updateHistoryButtons();
  }

  function updateHistoryButtons() {
    if (btnUndo) btnUndo.disabled = historyStack.length === 0;
    if (btnRedo) btnRedo.disabled = redoStack.length === 0;
  }

  function undo() {
    if (!historyStack.length) return;
    redoStack.push(cloneObj(project));
    project = historyStack.pop();
    reconcileProjectWithLibrary(project);
    selectedRef = null;
    saveProject();
    updateHistoryButtons();
    renderAll();
    window.showToast("Đã hoàn tác.", "info");
  }

  function redo() {
    if (!redoStack.length) return;
    historyStack.push(cloneObj(project));
    project = redoStack.pop();
    reconcileProjectWithLibrary(project);
    selectedRef = null;
    saveProject();
    updateHistoryButtons();
    renderAll();
    window.showToast("Đã làm lại.", "info");
  }

  function populateFromLibrary(targetProj) {
    targetProj.visual_clips = [];
    targetProj.audio_clips = [];
    if (library.video_assets?.length) {
      targetProj.visual_clips.push(makeVisualClipFromAsset("video", library.video_assets[0]));
    } else if (library.image_assets?.length) {
      targetProj.visual_clips.push(makeVisualClipFromAsset("image", library.image_assets[0]));
    }
    (library.audio_tracks || []).forEach((t) => {
      targetProj.audio_clips.push(makeAudioClipFromTrack(t));
    });
  }

  function makeVisualClipFromAsset(type, asset) {
    const dur = type === "video" ? Math.max(0.5, Number(asset.duration_seconds) || 10) : 10;
    return {
      id: uid("vis"),
      media_type: type,
      media_id: asset.id,
      title: asset.filename,
      source_duration: type === "video" ? dur : 0,
      trim_start: 0,
      duration: dur,
      speed: 1.0,
      fit_mode: "contain",
      flip_h: false,
      scale: 1.0,
      filter_preset: "none",
      brightness: 0.0,
      contrast: 1.0,
      saturation: 1.0,
      fade_in: 0.0,
      fade_out: 0.0,
    };
  }

  function makeAudioClipFromTrack(track) {
    const dur = Math.max(0.5, Number(track.duration_seconds) || 10);
    return {
      id: uid("aud"),
      media_id: track.id,
      title: track.title,
      source_duration: dur,
      trim_start: 0,
      duration: dur,
      volume: 1.0,
      speed: 1.0,
      fade_in: 0.0,
      fade_out: 0.0,
    };
  }

  function getTotalAudioDuration() {
    return project.audio_clips.reduce((acc, c) => acc + (Number(c.duration) || 0), 0);
  }

  function getTotalAudio2Duration() {
    return (project.audio2_clips || []).reduce((acc, c) => acc + (Number(c.duration) || 0), 0);
  }

  function getTotalVisualDuration() {
    return project.visual_clips.reduce((acc, c) => acc + (Number(c.duration) || 0), 0);
  }

  function getProjectTotalDuration() {
    const aud = getTotalAudioDuration();
    const aud2 = getTotalAudio2Duration();
    const vis = getTotalVisualDuration();
    if (aud > 0) return aud;
    if (aud2 > 0) return aud2;
    const txtMax = project.text_clips.reduce((m, t) => Math.max(m, t.start_time + t.duration), 0);
    return Math.max(vis, txtMax);
  }

  function isAudioTrack(track) {
    return track === "audio" || track === "audio2";
  }

  function getTrackClips(track) {
    if (track === "text") return project.text_clips;
    if (track === "visual") return project.visual_clips;
    if (track === "audio2") {
      if (!Array.isArray(project.audio2_clips)) project.audio2_clips = [];
      return project.audio2_clips;
    }
    return project.audio_clips;
  }

  function getEffectiveVisualClips() {
    const totalRef = getTotalAudioDuration() || getTotalAudio2Duration();
    const clips = project.visual_clips;
    let cursor = 0;
    return clips.map((c, idx) => {
      const isLast = idx === clips.length - 1;
      let effDur = c.duration;
      let isAutoExtended = false;
      if (isLast && project.auto_fit_visual && totalRef > 0 && cursor + effDur < totalRef) {
        effDur = totalRef - cursor;
        isAutoExtended = true;
      }
      const out = { clip: c, start: cursor, duration: effDur, baseDuration: c.duration, isAutoExtended };
      cursor += effDur;
      return out;
    });
  }

  function getAudioClipsWithOffsets() {
    let cursor = 0;
    return project.audio_clips.map((c) => {
      const out = { clip: c, start: cursor, duration: c.duration, baseDuration: c.duration, isAutoExtended: false };
      cursor += c.duration;
      return out;
    });
  }

  function getEffectiveAudio2Clips() {
    const totalRef = getTotalAudioDuration() || getTotalVisualDuration();
    const clips = project.audio2_clips || [];
    let cursor = 0;
    return clips.map((c, idx) => {
      const isLast = idx === clips.length - 1;
      let effDur = c.duration;
      let isAutoExtended = false;
      if (isLast && project.auto_fit_audio2 && totalRef > 0 && cursor + effDur < totalRef) {
        effDur = totalRef - cursor;
        isAutoExtended = true;
      }
      const out = { clip: c, start: cursor, duration: effDur, baseDuration: c.duration, isAutoExtended };
      cursor += effDur;
      return out;
    });
  }

  function findMediaAsset(type, mediaId) {
    if (type === "video") return (library.video_assets || []).find((v) => v.id === mediaId);
    if (type === "image") return (library.image_assets || []).find((i) => i.id === mediaId);
    if (type === "audio") return (library.audio_tracks || []).find((a) => a.id === mediaId);
    return null;
  }

  // --- Left Rail & Drawer Rendering ---
  let auditionAudio = new Audio();
  let auditioningId = null;

  function updateRailCounts() {
    const mediaCount = (library.video_assets?.length || 0) + (library.image_assets?.length || 0);
    const audioCount = library.audio_tracks?.length || 0;
    const mediaBadge = document.getElementById("rail-count-media");
    const audioBadge = document.getElementById("rail-count-audio");
    if (mediaBadge) {
      mediaBadge.textContent = String(mediaCount);
      mediaBadge.classList.toggle("hidden", mediaCount === 0);
    }
    if (audioBadge) {
      audioBadge.textContent = String(audioCount);
      audioBadge.classList.toggle("hidden", audioCount === 0);
    }
  }

  function updateRailTabStyles() {
    updateRailCounts();
    document.querySelectorAll(".bin-tab-btn").forEach((b) => {
      const active = b.dataset.binTab === activeBinTab;
      b.className = `bin-tab-btn relative w-full py-2.5 rounded-xl flex flex-col items-center gap-1 text-[11px] font-medium border transition ${
        active
          ? "bg-gradient-to-b from-cyan-500/20 to-indigo-500/15 text-cyan-300 border-cyan-400/35 shadow-sm"
          : "text-slate-400 border-transparent hover:bg-white/[0.05] hover:text-white"
      }`;
    });
    document.querySelectorAll(".media-sub-btn").forEach((b) => {
      const active = b.dataset.mediaSub === activeMediaSub;
      b.className = `media-sub-btn rounded-lg py-1.5 transition ${
        active ? "bg-slate-800 font-semibold text-white shadow-sm" : "text-slate-400 hover:text-white"
      }`;
    });
  }

  function renderMediaBin() {
    if (!binContent) return;
    updateRailCounts();
    if (binMediaSubtabs) binMediaSubtabs.classList.toggle("hidden", activeBinTab !== "media");
    if (binSearchWrap) binSearchWrap.classList.toggle("hidden", activeBinTab === "text" || activeBinTab === "filters" || activeBinTab === "upload");
    if (binHeaderBar) binHeaderBar.classList.toggle("hidden", activeBinTab === "text" || activeBinTab === "filters" || activeBinTab === "upload");

    const q = binSearchQuery.trim().toLowerCase();

    if (activeBinTab === "media" && activeMediaSub === "video") {
      const videos = (library.video_assets || []).filter((v) => !q || v.filename.toLowerCase().includes(q));
      if (!videos.length) {
        binContent.innerHTML = `
          <div class="rounded-2xl border border-dashed border-slate-700/80 bg-[#0b0e14]/60 p-5 text-center text-xs text-slate-300 space-y-2">
            <div class="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-300">
              <i class="fa-solid fa-film text-base"></i>
            </div>
            <p class="font-medium">${q ? "Không tìm thấy video phù hợp" : "Chưa có video nào trong thư viện"}</p>
            <button type="button" data-jump-upload="video" class="inline-flex items-center gap-1.5 rounded-xl bg-cyan-400/15 border border-cyan-400/30 px-3 py-1.5 text-xs font-medium text-cyan-300 hover:bg-cyan-400/25 transition">
              <i class="fa-solid fa-cloud-arrow-up"></i> Tải video lên ngay
            </button>
          </div>`;
        return;
      }
      binContent.innerHTML = `<div class="grid grid-cols-2 gap-2.5">${videos
        .map(
          (v) => `
          <div data-dbl-video="${escapeHtml(v.id)}" title="Nhấp đúp hoặc bấm + để thêm vào Timeline"
               class="group relative rounded-xl border border-white/[0.08] bg-[#0b0e14]/85 overflow-hidden hover:border-indigo-400/60 hover:shadow-lg transition cursor-pointer">
            <div class="relative aspect-video bg-black overflow-hidden">
              <video src="${v.preview_url}" muted preload="metadata" class="h-full w-full object-cover"></video>
              <span class="absolute bottom-1.5 left-1.5 rounded-md bg-black/75 px-1.5 py-0.5 font-mono text-[9px] text-white backdrop-blur-sm">${v.duration_seconds}s</span>
              <button type="button" data-add-video="${escapeHtml(v.id)}"
                      class="absolute bottom-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-lg bg-cyan-400 text-slate-950 text-[11px] shadow-md hover:bg-cyan-300 hover:scale-105 transition" title="Thêm vào Timeline">
                <i class="fa-solid fa-plus"></i>
              </button>
              <button type="button" data-del-media="video" data-file-id="${escapeHtml(v.id)}" data-filename="${escapeHtml(v.filename)}"
                      class="opacity-0 group-hover:opacity-100 absolute top-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-lg bg-black/75 text-rose-300 text-[10px] hover:bg-rose-500 hover:text-white transition" title="Xóa tệp">
                <i class="fa-regular fa-trash-can"></i>
              </button>
            </div>
            <div class="px-2.5 py-2">
              <p class="truncate text-[11px] font-medium text-slate-100" title="${escapeHtml(v.filename)}">${escapeHtml(v.filename)}</p>
              <p class="font-mono text-[9px] text-slate-400 mt-0.5">${v.resolution || "Video"} · ${v.size_display}</p>
            </div>
          </div>`
        )
        .join("")}</div>`;
    } else if (activeBinTab === "media" && activeMediaSub === "image") {
      const imgs = (library.image_assets || []).filter((i) => !q || i.filename.toLowerCase().includes(q));
      if (!imgs.length) {
        binContent.innerHTML = `
          <div class="rounded-2xl border border-dashed border-slate-700/80 bg-[#0b0e14]/60 p-5 text-center text-xs text-slate-300 space-y-2">
            <div class="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-teal-500/15 text-teal-300">
              <i class="fa-regular fa-image text-base"></i>
            </div>
            <p class="font-medium">${q ? "Không tìm thấy ảnh phù hợp" : "Chưa có ảnh tĩnh nào trong thư viện"}</p>
            <button type="button" data-jump-upload="image" class="inline-flex items-center gap-1.5 rounded-xl bg-cyan-400/15 border border-cyan-400/30 px-3 py-1.5 text-xs font-medium text-cyan-300 hover:bg-cyan-400/25 transition">
              <i class="fa-solid fa-cloud-arrow-up"></i> Tải ảnh lên ngay
            </button>
          </div>`;
        return;
      }
      binContent.innerHTML = `<div class="grid grid-cols-2 gap-2.5">${imgs
        .map(
          (img) => `
          <div data-dbl-image="${escapeHtml(img.id)}" title="Nhấp đúp hoặc bấm + để thêm vào Timeline"
               class="group relative rounded-xl border border-white/[0.08] bg-[#0b0e14]/85 overflow-hidden hover:border-teal-400/60 hover:shadow-lg transition cursor-pointer">
            <div class="relative aspect-video bg-black overflow-hidden flex items-center justify-center">
              <img src="${img.preview_url}" alt="${escapeHtml(img.filename)}" class="h-full w-full object-cover" />
              <span class="absolute bottom-1.5 left-1.5 rounded-md bg-black/75 px-1.5 py-0.5 font-mono text-[9px] text-teal-200 backdrop-blur-sm">${img.resolution || "IMG"}</span>
              <button type="button" data-add-image="${escapeHtml(img.id)}"
                      class="absolute bottom-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-lg bg-cyan-400 text-slate-950 text-[11px] shadow-md hover:bg-cyan-300 hover:scale-105 transition" title="Thêm vào Timeline">
                <i class="fa-solid fa-plus"></i>
              </button>
              <button type="button" data-del-media="image" data-file-id="${escapeHtml(img.id)}" data-filename="${escapeHtml(img.filename)}"
                      class="opacity-0 group-hover:opacity-100 absolute top-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-lg bg-black/75 text-rose-300 text-[10px] hover:bg-rose-500 hover:text-white transition" title="Xóa tệp">
                <i class="fa-regular fa-trash-can"></i>
              </button>
            </div>
            <div class="px-2.5 py-2">
              <p class="truncate text-[11px] font-medium text-slate-100" title="${escapeHtml(img.filename)}">${escapeHtml(img.filename)}</p>
              <p class="font-mono text-[9px] text-slate-400 mt-0.5">${img.size_display}</p>
            </div>
          </div>`
        )
        .join("")}</div>`;
    } else if (activeBinTab === "audio") {
      const tracks = (library.audio_tracks || []).filter((t) => !q || t.title.toLowerCase().includes(q) || t.filename.toLowerCase().includes(q));
      if (!tracks.length) {
        binContent.innerHTML = `
          <div class="rounded-2xl border border-dashed border-slate-700/80 bg-[#0b0e14]/60 p-5 text-center text-xs text-slate-300 space-y-2">
            <div class="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-300">
              <i class="fa-solid fa-music text-base"></i>
            </div>
            <p class="font-medium">${q ? "Không tìm thấy bài hát phù hợp" : "Chưa có bài nhạc nào trong thư viện"}</p>
            <button type="button" data-jump-upload="audio" class="inline-flex items-center gap-1.5 rounded-xl bg-emerald-400/15 border border-emerald-400/30 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-400/25 transition">
              <i class="fa-solid fa-cloud-arrow-up"></i> Tải nhạc lên ngay
            </button>
          </div>`;
        return;
      }
      binContent.innerHTML = tracks
        .map((t) => {
          const isAudPlaying = auditioningId === t.id && !auditionAudio.paused;
          return `
          <div data-dbl-audio="${escapeHtml(t.id)}" title="Nhấp đúp hoặc bấm + để thêm bài hát vào Timeline"
               class="group flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-[#0b0e14]/85 px-2.5 py-2.5 hover:border-emerald-400/50 transition cursor-pointer">
            <div class="flex items-center gap-2.5 min-w-0">
              <button type="button" data-audition-id="${escapeHtml(t.id)}" data-audition-url="${escapeHtml(t.preview_url)}"
                      class="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${isAudPlaying ? "bg-emerald-400 text-slate-950 shadow-sm" : "bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/30"} text-[11px] transition" title="Nghe thử">
                <i class="fa-solid ${isAudPlaying ? "fa-stop" : "fa-play"}"></i>
              </button>
              <div class="min-w-0">
                <p class="truncate text-xs font-medium text-slate-100" title="${escapeHtml(t.filename)}">${escapeHtml(t.title)}</p>
                <p class="font-mono text-[10px] text-slate-400 mt-0.5">${t.duration_hms} · ${t.size_display}</p>
              </div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button type="button" data-del-media="audio" data-file-id="${escapeHtml(t.id)}" data-filename="${escapeHtml(t.filename)}"
                      class="opacity-0 group-hover:opacity-100 flex h-7 w-7 items-center justify-center rounded-lg border border-white/[0.06] text-[11px] text-slate-400 hover:border-rose-500/40 hover:text-rose-300 transition" title="Xóa tệp">
                <i class="fa-regular fa-trash-can"></i>
              </button>
              <button type="button" data-add-audio="${escapeHtml(t.id)}"
                      class="flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-400/20 border border-emerald-400/35 text-xs text-emerald-300 hover:bg-emerald-400 hover:text-slate-950 transition" title="Thêm vào Nhạc nền (Track 1)">
                <i class="fa-solid fa-plus"></i>
              </button>
              <button type="button" data-add-audio2="${escapeHtml(t.id)}"
                      class="flex h-7 px-1.5 items-center justify-center rounded-lg bg-teal-400/15 border border-teal-400/35 text-[10px] font-mono font-semibold text-teal-300 hover:bg-teal-400 hover:text-slate-950 transition" title="Thêm vào Âm thanh 2 (Track phụ song song)">
                +T2
              </button>
            </div>
          </div>`;
        })
        .join("");
    } else if (activeBinTab === "text") {
      binContent.innerHTML = `
        <div class="space-y-3">
          <div class="rounded-2xl border border-white/[0.08] bg-[#0b0e14]/80 p-3.5 space-y-2.5">
            <div>
              <p class="text-xs font-bold text-amber-300 flex items-center gap-1.5"><i class="fa-solid fa-font"></i> Chèn chữ lên Video</p>
              <p class="text-[11px] text-slate-400 mt-0.5">Sau khi chèn, bạn có thể kéo chữ tới bất kỳ vị trí nào trên khung hình.</p>
            </div>
            <input id="new-text-input" type="text" value="Lofi Study Mix · Chill Beats"
                   class="w-full rounded-xl border border-white/[0.09] bg-slate-900/90 px-3 py-2 text-xs text-white focus:border-amber-400 focus:outline-none" />
            <button type="button" id="btn-add-text-clip"
                    class="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-400 px-3 py-2 text-xs font-bold text-slate-950 hover:bg-amber-300 transition">
              <i class="fa-solid fa-plus"></i> Chèn tại ${fmtTimecode(playhead, false)}
            </button>
          </div>
          <p class="text-[11px] font-medium text-slate-400 px-1">Mẫu chữ gợi ý (bấm để dùng ngay):</p>
          <div class="grid grid-cols-1 gap-2">
            <button type="button" data-preset-text="Now Playing · Chill Mix" data-preset-x="50" data-preset-y="88" data-preset-size="38" data-preset-color="#ffffff"
                    class="flex items-center gap-2.5 rounded-xl border border-white/[0.08] bg-[#0b0e14]/70 px-3 py-2.5 text-left text-xs text-slate-200 hover:border-amber-400/50 hover:bg-amber-500/10 transition">
              <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-500/15 text-amber-300"><i class="fa-solid fa-music text-xs"></i></span>
              <span>Chú thích bài hát (Dưới màn hình)</span>
            </button>
            <button type="button" data-preset-text="DEEP FOCUS PLAYLIST" data-preset-x="50" data-preset-y="50" data-preset-size="56" data-preset-color="#22d3ee"
                    class="flex items-center gap-2.5 rounded-xl border border-white/[0.08] bg-[#0b0e14]/70 px-3 py-2.5 text-left text-xs text-slate-200 hover:border-cyan-400/50 hover:bg-cyan-500/10 transition">
              <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-cyan-500/15 text-cyan-300"><i class="fa-solid fa-wand-magic-sparkles text-xs"></i></span>
              <span>Tiêu đề lớn (Giữa khung hình)</span>
            </button>
            <button type="button" data-preset-text="VIBECUT STUDIO" data-preset-x="50" data-preset-y="10" data-preset-size="30" data-preset-color="#facc15"
                    class="flex items-center gap-2.5 rounded-xl border border-white/[0.08] bg-[#0b0e14]/70 px-3 py-2.5 text-left text-xs text-slate-200 hover:border-amber-300/50 hover:bg-amber-500/10 transition">
              <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-400/15 text-amber-300"><i class="fa-solid fa-thumbtack text-xs"></i></span>
              <span>Tên kênh / Watermark (Trên cùng)</span>
            </button>
          </div>
        </div>`;
    } else if (activeBinTab === "filters") {
      const targetVis =
        selectedRef?.track === "visual"
          ? project.visual_clips.find((c) => c.id === selectedRef.id)
          : project.visual_clips[0];
      const activePreset = targetVis?.filter_preset || "none";

      binContent.innerHTML = `
        <div class="space-y-3">
          <div class="rounded-xl border border-white/[0.07] bg-[#0b0e14]/70 px-3 py-2 text-[11px] text-slate-300">
            <i class="fa-solid fa-palette text-cyan-400 mr-1.5"></i>
            Áp dụng cho: <strong class="text-white">${selectedRef?.track === "visual" ? "Clip nền đang chọn" : "Tất cả hình & video nền"}</strong>
          </div>
          <div class="grid grid-cols-2 gap-2.5">
            ${FILTER_PRESETS.map(
              (fp) => `
              <button type="button" data-apply-filter="${fp.id}"
                      class="rounded-xl border p-2.5 text-left transition ${
                        activePreset === fp.id
                          ? "border-cyan-400 bg-cyan-500/15 ring-1 ring-cyan-400/50"
                          : "border-white/[0.08] bg-[#0b0e14]/80 hover:border-slate-500"
                      }">
                <div class="h-10 w-full rounded-lg bg-gradient-to-br ${fp.swatch} mb-2 shadow-inner"></div>
                <span class="block text-[11px] font-semibold text-white truncate">${fp.name}</span>
              </button>`
            ).join("")}
          </div>
        </div>`;
    } else if (activeBinTab === "upload") {
      binContent.innerHTML = `
        <div class="space-y-3">
          <p class="text-[11px] text-slate-400 px-0.5">Chọn hoặc kéo thả nhiều tệp cùng lúc để tải vào thư viện:</p>
          ${renderMiniUploadCard("audio", "Tải lên Nhạc (.mp3, .wav, .flac...)", mediaExts.audio || "")}
          ${renderMiniUploadCard("video", "Tải lên Video nền (.mp4, .mov...)", mediaExts.video || "")}
          ${renderMiniUploadCard("image", "Tải lên Ảnh tĩnh (.jpg, .png...)", mediaExts.image || "")}
        </div>`;
      bindEditorUploadZones();
    }
  }

  const UPLOAD_CARD_STYLES = {
    audio: {
      icon: "fa-music",
      iconWrap: "bg-emerald-500/15 text-emerald-300 border-emerald-500/25",
      hoverBorder: "hover:border-emerald-400/60",
      phaseText: "text-emerald-300",
      barBg: "bg-emerald-400",
    },
    video: {
      icon: "fa-film",
      iconWrap: "bg-indigo-500/15 text-indigo-300 border-indigo-500/25",
      hoverBorder: "hover:border-indigo-400/60",
      phaseText: "text-indigo-300",
      barBg: "bg-indigo-400",
    },
    image: {
      icon: "fa-regular fa-image",
      iconWrap: "bg-cyan-500/15 text-cyan-300 border-cyan-500/25",
      hoverBorder: "hover:border-cyan-400/60",
      phaseText: "text-cyan-300",
      barBg: "bg-cyan-400",
    },
  };

  function renderMiniUploadCard(kind, title, exts) {
    const st = UPLOAD_CARD_STYLES[kind] || UPLOAD_CARD_STYLES.image;
    const iconCls = st.icon.includes("fa-regular") ? st.icon : `fa-solid ${st.icon}`;
    return `
      <div id="ed-drop-${kind}" class="cursor-pointer rounded-2xl border border-dashed border-slate-700/90 bg-[#0b0e14]/80 p-3.5 ${st.hoverBorder} hover:bg-[#0f141e] transition">
        <input id="ed-input-${kind}" type="file" multiple accept="${escapeHtml(exts)}" class="hidden" />
        <div class="flex items-center gap-3">
          <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${st.iconWrap}">
            <i class="${iconCls} text-sm"></i>
          </div>
          <div class="min-w-0">
            <p class="text-xs font-semibold text-white truncate">${title}</p>
            <p class="upload-status-text text-[11px] text-slate-400 mt-0.5">Bấm chọn tệp hoặc kéo thả vào đây</p>
          </div>
        </div>
        <div class="upload-progress-panel hidden mt-3 pt-2.5 border-t border-white/[0.06] space-y-1.5">
          <div class="flex justify-between text-[11px]">
            <span class="upload-phase ${st.phaseText} truncate font-medium">Đang tải...</span>
            <span class="upload-pct font-mono font-semibold text-white">0%</span>
          </div>
          <div class="h-2 w-full rounded-full bg-slate-800 overflow-hidden">
            <div class="upload-bar h-full ${st.barBg} rounded-full transition-all duration-150" style="width: 0%"></div>
          </div>
          <div class="flex justify-between items-center text-[10px] text-slate-400">
            <span class="upload-bytes font-mono">0 B</span>
            <span class="upload-speed font-mono text-emerald-400">0 MB/s</span>
          </div>
        </div>
      </div>`;
  }

  const uploadStates = {
    audio: { active: false, phase: "", pct: 0, bytesText: "0 B", speedText: "0 MB/s" },
    video: { active: false, phase: "", pct: 0, bytesText: "0 B", speedText: "0 MB/s" },
    image: { active: false, phase: "", pct: 0, bytesText: "0 B", speedText: "0 MB/s" },
  };

  function hasAnyActiveUpload() {
    return Object.values(uploadStates).some((s) => s.active);
  }

  function syncUploadCardDOM(kind) {
    const st = uploadStates[kind];
    const zone = document.getElementById(`ed-drop-${kind}`);
    if (!st || !zone) return;

    const statusEl = zone.querySelector(".upload-status-text");
    const panel = zone.querySelector(".upload-progress-panel");
    const phaseEl = zone.querySelector(".upload-phase");
    const pctEl = zone.querySelector(".upload-pct");
    const barEl = zone.querySelector(".upload-bar");
    const bytesEl = zone.querySelector(".upload-bytes");
    const speedEl = zone.querySelector(".upload-speed");

    if (st.active) {
      zone.dataset.uploading = "1";
      if (statusEl) statusEl.textContent = "Đang tải lên...";
      if (panel) panel.classList.remove("hidden");
      if (phaseEl) phaseEl.textContent = st.phase || "Đang tải...";
      if (pctEl) pctEl.textContent = `${st.pct.toFixed(1)}%`;
      if (barEl) barEl.style.width = `${st.pct.toFixed(1)}%`;
      if (bytesEl) bytesEl.textContent = st.bytesText;
      if (speedEl) speedEl.textContent = st.speedText;
    } else {
      delete zone.dataset.uploading;
      if (statusEl) statusEl.textContent = "Bấm chọn tệp hoặc kéo thả vào đây";
      if (panel) panel.classList.add("hidden");
    }
  }

  function bindEditorUploadZones() {
    ["audio", "video", "image"].forEach((kind) => {
      const zone = document.getElementById(`ed-drop-${kind}`);
      const input = document.getElementById(`ed-input-${kind}`);
      if (!zone || !input) return;

      syncUploadCardDOM(kind);

      zone.onclick = () => {
        if (!uploadStates[kind]?.active) input.click();
      };
      zone.ondragover = (e) => {
        e.preventDefault();
        zone.classList.add("border-cyan-400");
      };
      zone.ondragleave = () => zone.classList.remove("border-cyan-400");
      zone.ondrop = (e) => {
        e.preventDefault();
        zone.classList.remove("border-cyan-400");
        if (e.dataTransfer?.files?.length && !uploadStates[kind]?.active) {
          uploadFromEditor(e.dataTransfer.files, kind, input);
        }
      };
      input.onchange = () => {
        if (input.files?.length && !uploadStates[kind]?.active) {
          uploadFromEditor(input.files, kind, input);
        }
      };
    });
  }

  async function uploadFromEditor(fileList, kind, inputEl) {
    const files = Array.from(fileList);
    const st = uploadStates[kind];
    if (!files.length || !st || st.active) return;

    const totalBytes = files.reduce((a, f) => a + (f.size || 0), 0);
    st.active = true;
    st.phase = `0/${files.length}`;
    st.pct = 0;
    st.bytesText = `0 B / ${formatBytesJS(totalBytes)}`;
    st.speedText = "0.0 MB/s";
    syncUploadCardDOM(kind);

    let completedBytes = 0;
    const startT = performance.now();
    let uploadSucceeded = false;

    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        st.phase = `${i + 1}/${files.length}: ${file.name}`;
        syncUploadCardDOM(kind);

        await new Promise((resolve, reject) => {
          const fd = new FormData();
          fd.append("files", file);
          const xhr = new XMLHttpRequest();
          xhr.upload.onprogress = (e) => {
            const loaded = e.lengthComputable ? Math.min(e.loaded, file.size || e.loaded) : 0;
            const overall = Math.min(totalBytes, completedBytes + loaded);
            const pct = totalBytes > 0 ? (overall / totalBytes) * 100 : 100;
            const mbps = overall / (1024 * 1024) / Math.max(0.05, (performance.now() - startT) / 1000);
            st.pct = pct;
            st.bytesText = `${formatBytesJS(overall)} / ${formatBytesJS(totalBytes)}`;
            st.speedText = `${mbps.toFixed(1)} MB/s`;
            syncUploadCardDOM(kind);
          };
          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve();
            } else {
              let msg = "Upload thất bại";
              try {
                const parsed = JSON.parse(xhr.responseText || "{}");
                if (parsed.detail) msg = parsed.detail;
              } catch {
                // ignore JSON parse error
              }
              reject(new Error(msg));
            }
          };
          xhr.onerror = () => reject(new Error("Lỗi mạng khi upload"));
          xhr.open("POST", `/api/media/upload/${kind}`);
          xhr.send(fd);
        });
        completedBytes += file.size || 0;
      }

      uploadSucceeded = true;
      const stateRes = await fetch("/api/media/state");
      if (stateRes.ok) library = await stateRes.json();
      updateRailCounts();
      window.showToast(`Đã tải lên ${files.length} tệp thành công!`, "success");
    } catch (err) {
      window.showToast(err.message || "Lỗi upload", "error");
    } finally {
      st.active = false;
      syncUploadCardDOM(kind);
      if (inputEl) inputEl.value = "";

      if (uploadSucceeded && !hasAnyActiveUpload()) {
        if (activeBinTab === "upload") {
          if (kind === "audio") {
            activeBinTab = "audio";
          } else {
            activeBinTab = "media";
            activeMediaSub = kind;
          }
          updateRailTabStyles();
          renderMediaBin();
        } else {
          renderMediaBin();
        }
      } else if (uploadSucceeded && activeBinTab !== "upload") {
        renderMediaBin();
      }
    }
  }

  // --- Timeline Rendering ---
  const ZOOM_RULER_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400];

  function renderTimeline() {
    const totalDur = Math.max(10, getProjectTotalDuration());
    const widthPx = Math.max(timelineScroll.clientWidth, Math.ceil(totalDur * pxPerSec) + 120);
    timelineCanvas.style.width = `${widthPx}px`;

    const minLabelPx = 88;
    let stepSec = ZOOM_RULER_STEPS.find((s) => s * pxPerSec >= minLabelPx);
    if (!stepSec) {
      stepSec = Math.ceil(minLabelPx / Math.max(0.01, pxPerSec) / 3600) * 3600;
    }

    let rulerHtml = "";
    const halfStep = stepSec / 2;
    const showMinorTicks = halfStep * pxPerSec >= 10;
    const totalTicks = Math.ceil((totalDur + stepSec) / halfStep);
    for (let i = 0; i <= totalTicks; i++) {
      const t = i * halfStep;
      const left = t * pxPerSec;
      const isMajor = i % 2 === 0;
      if (isMajor) {
        rulerHtml += `<div class="absolute top-0 bottom-0 border-l border-slate-600/80 pl-1.5 text-[10px] font-mono text-slate-400 pt-1 whitespace-nowrap select-none pointer-events-none" style="left:${left}px">${fmtTimecode(t, false)}</div>`;
      } else if (showMinorTicks) {
        rulerHtml += `<div class="absolute bottom-0 h-2 border-l border-slate-800 pointer-events-none" style="left:${left}px"></div>`;
      }
    }
    timelineRuler.innerHTML = rulerHtml;

    // Track T (Text)
    if (!project.text_clips.length) {
      trackTextEl.innerHTML = `<button type="button" data-jump-bin="text" class="px-4 text-[11px] text-slate-500 hover:text-amber-300 transition cursor-pointer"><i class="fa-solid fa-plus-circle mr-1.5 text-amber-400/70"></i>Bấm vào đây hoặc chọn tab Văn bản để thêm chữ trên video</button>`;
    } else {
      trackTextEl.innerHTML = project.text_clips
        .map((tc) => {
          const left = tc.start_time * pxPerSec;
          const w = Math.max(6, tc.duration * pxPerSec);
          const sel = selectedRef?.track === "text" && selectedRef.id === tc.id;
          const padCls = w < 24 ? "px-0.5" : "px-2";
          const labelHtml =
            w >= 28
              ? `<span class="truncate font-medium pointer-events-none"><i class="fa-solid fa-font text-[9px] mr-1"></i>${escapeHtml(tc.text)}</span>`
              : "";
          const resizeHtml =
            w >= 16
              ? `<div data-resize-clip="text" data-clip-id="${tc.id}" class="clip-resize-handle absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize bg-amber-300/70"></div>`
              : "";
          return `
            <div data-track="text" data-clip-id="${tc.id}" title="${escapeHtml(tc.text)}"
                 class="clip-block absolute top-1.5 bottom-1.5 rounded-lg border ${padCls} flex items-center justify-between text-[11px] cursor-grab active:cursor-grabbing overflow-hidden ${
                   sel ? "is-selected border-amber-300 bg-amber-500/35 ring-2 ring-amber-400/50 text-white" : "border-amber-500/50 bg-amber-500/20 text-amber-100 hover:bg-amber-500/30"
                 }"
                 style="left:${left}px;width:${w}px">
              ${labelHtml}
              ${resizeHtml}
            </div>`;
        })
        .join("");
    }

    // Track V1 (Visual)
    const effVisuals = getEffectiveVisualClips();
    if (!effVisuals.length) {
      trackVisualEl.innerHTML = `<button type="button" data-jump-bin="media" class="px-4 text-[11px] text-slate-400 hover:text-indigo-300 transition cursor-pointer"><i class="fa-solid fa-film mr-1.5 text-indigo-400/80"></i>Chưa có hình nền — bấm để chọn Video hoặc Ảnh tĩnh ở cột trái</button>`;
    } else {
      trackVisualEl.innerHTML = effVisuals
        .map((item) => {
          const c = item.clip;
          const left = item.start * pxPerSec;
          const baseW = Math.max(2, item.baseDuration * pxPerSec);
          const totalW = Math.max(2, item.duration * pxPerSec);
          const sel = selectedRef?.track === "visual" && selectedRef.id === c.id;
          const isImg = c.media_type === "image";
          const baseCls = isImg
            ? sel
              ? "is-selected border-teal-300 bg-teal-500/35 ring-2 ring-teal-400/50"
              : "border-teal-500/50 bg-teal-500/20 hover:bg-teal-500/30"
            : sel
            ? "is-selected border-indigo-300 bg-indigo-500/40 ring-2 ring-indigo-400/50"
            : "border-indigo-500/50 bg-indigo-500/25 hover:bg-indigo-500/35";

          const extOverlay =
            item.isAutoExtended && totalW - baseW >= 6
              ? `<div class="absolute top-0 bottom-0 right-0 border-l border-dashed border-white/35 bg-white/[0.06] pointer-events-none" style="left:${baseW}px"></div>`
              : "";
          const padCls = totalW < 24 ? "px-0.5" : "px-2.5";
          const iconHtml =
            totalW >= 18
              ? `<i class="shrink-0 text-[10px] ${isImg ? "fa-regular fa-image text-teal-300" : "fa-solid fa-film text-indigo-300"}"></i>`
              : "";
          const titleHtml =
            totalW >= 44 ? `<span class="min-w-0 flex-1 truncate font-medium text-white">${escapeHtml(c.title)}</span>` : "";
          const loopBadgeHtml =
            item.isAutoExtended && totalW >= 148
              ? `<span class="shrink-0 rounded-md bg-white/15 px-1.5 py-0.5 text-[9px] font-medium text-indigo-100 whitespace-nowrap"><i class="fa-solid fa-repeat mr-1 text-[8px]"></i>Lặp khớp nhạc</span>`
              : "";
          const durHtml =
            totalW >= 90
              ? `<span class="ml-auto shrink-0 font-mono text-[10px] text-slate-200/85 pr-1 whitespace-nowrap">${fmtTimecode(item.duration, false)}</span>`
              : "";
          const resizeHtml =
            totalW >= 18
              ? `<div data-resize-clip="visual" data-clip-id="${c.id}" class="clip-resize-handle absolute right-0 top-0 bottom-0 z-20 w-2 cursor-ew-resize bg-white/60"></div>`
              : "";

          return `
            <div data-track="visual" data-clip-id="${c.id}" draggable="true" title="${escapeHtml(c.title)} (${fmtTimecode(item.duration, false)})"
                 class="clip-block absolute top-1.5 bottom-1.5 rounded-lg border ${padCls} flex items-center text-[11px] cursor-pointer overflow-hidden ${baseCls}"
                 style="left:${left}px;width:${totalW}px">
              ${extOverlay}
              <div class="relative z-10 flex items-center gap-1.5 w-full min-w-0">
                ${iconHtml}
                ${titleHtml}
                ${loopBadgeHtml}
                ${durHtml}
              </div>
              ${resizeHtml}
            </div>`;
        })
        .join("");
    }

    function renderAudioTrackClips(trackEl, items, trackName, styleCfg) {
      if (!trackEl) return;
      if (!items.length) {
        trackEl.innerHTML = `<button type="button" data-jump-bin="audio" class="px-4 text-[11px] text-slate-400 ${styleCfg.emptyHover} transition cursor-pointer"><i class="fa-solid ${styleCfg.emptyIcon} mr-1.5 ${styleCfg.emptyIconCls}"></i>${styleCfg.emptyText}</button>`;
        return;
      }
      trackEl.innerHTML = items
        .map((item, idx) => {
          const c = item.clip;
          const left = item.start * pxPerSec;
          const baseW = Math.max(2, (item.baseDuration || item.duration) * pxPerSec);
          const w = Math.max(2, item.duration * pxPerSec);
          const sel = selectedRef?.track === trackName && selectedRef.id === c.id;
          const padCls = w < 20 ? "px-0.5" : "px-2";
          const extOverlay = item.isAutoExtended
            ? `<div class="absolute top-0 bottom-0 right-0 pointer-events-none border-l border-dashed border-white/25 bg-black/25" style="left:${baseW}px"></div>`
            : "";
          const idxHtml =
            w >= 18
              ? `<span class="shrink-0 rounded bg-black/40 px-1.5 py-0.5 font-mono text-[9px] ${styleCfg.badgeText}">${idx + 1}</span>`
              : "";
          const titleHtml =
            w >= 48 ? `<span class="truncate font-medium text-white">${escapeHtml(c.title)}</span>` : "";
          const loopBadgeHtml =
            item.isAutoExtended && w >= 150
              ? `<span class="hidden sm:inline-flex shrink-0 items-center gap-1 rounded bg-black/35 px-1.5 py-0.5 text-[9px] ${styleCfg.badgeText}"><i class="fa-solid fa-repeat text-[8px]"></i>Lặp khớp nhạc</span>`
              : "";
          const durHtml =
            w >= 104
              ? `<span class="ml-auto shrink-0 font-mono text-[10px] ${styleCfg.durText} pr-1">${fmtTimecode(item.duration, false)}</span>`
              : "";
          const resizeHtml =
            w >= 18
              ? `<div data-resize-clip="${trackName}" data-clip-id="${c.id}" class="clip-resize-handle absolute right-0 top-0 bottom-0 z-20 w-2 cursor-ew-resize ${styleCfg.resizeBg}"></div>`
              : "";
          return `
            <div data-track="${trackName}" data-clip-id="${c.id}" draggable="true" title="${idx + 1}. ${escapeHtml(c.title)} (${fmtTimecode(item.duration, false)})"
                 class="clip-block audio-waveform-bg absolute top-1.5 bottom-1.5 rounded-lg border ${padCls} flex items-start pt-1.5 gap-1.5 text-[11px] cursor-pointer overflow-hidden ${
                   sel ? styleCfg.selCls : styleCfg.idleCls
                 }"
                 style="left:${left}px;width:${w}px">
              ${extOverlay}
              <div class="relative z-10 flex items-center gap-1.5 w-full min-w-0">
                ${idxHtml}
                ${titleHtml}
                ${loopBadgeHtml}
                ${durHtml}
              </div>
              ${resizeHtml}
            </div>`;
        })
        .join("");
    }

    // Track A1 (Audio) & Track A2 (Audio 2)
    renderAudioTrackClips(trackAudioEl, getAudioClipsWithOffsets(), "audio", {
      emptyIcon: "fa-music",
      emptyIconCls: "text-emerald-400/80",
      emptyHover: "hover:text-emerald-300",
      emptyText: "Chưa có bài hát — bấm để chọn nhạc hoặc nhấn Nạp nhanh Playlist",
      badgeText: "text-emerald-200",
      durText: "text-emerald-200/80",
      resizeBg: "bg-emerald-300/70",
      selCls: "is-selected border-emerald-300 bg-emerald-500/30 ring-2 ring-emerald-400/50",
      idleCls: "border-emerald-500/50 bg-emerald-500/15 hover:bg-emerald-500/25",
    });
    renderAudioTrackClips(trackAudio2El, getEffectiveAudio2Clips(), "audio2", {
      emptyIcon: "fa-wave-square",
      emptyIconCls: "text-teal-400/80",
      emptyHover: "hover:text-teal-300",
      emptyText: "Track phụ trống — bấm +T2 ở tab Âm thanh để thêm tiếng mưa, lửa trại...",
      badgeText: "text-teal-200",
      durText: "text-teal-200/80",
      resizeBg: "bg-teal-300/70",
      selCls: "is-selected border-teal-300 bg-teal-500/30 ring-2 ring-teal-400/50",
      idleCls: "border-teal-500/50 bg-teal-500/15 hover:bg-teal-500/25",
    });

    if (timelineZoomLabel) {
      if (stepSec >= 3600) timelineZoomLabel.textContent = `${Math.round(stepSec / 3600)}h/ô`;
      else if (stepSec >= 60) timelineZoomLabel.textContent = `${Math.round(stepSec / 60)}p/ô`;
      else timelineZoomLabel.textContent = `${stepSec}s/ô`;
    }
    updatePlayheadUI();
    updateDurationHeaders();
  }

  function updateDurationHeaders() {
    const tot = getProjectTotalDuration();
    if (topTotalDuration) topTotalDuration.textContent = fmtTimecode(tot, false);
    if (transportTotal) transportTotal.textContent = fmtTimecode(tot, true);
  }

  function updatePlayheadUI() {
    if (timelinePlayhead) timelinePlayhead.style.left = `${playhead * pxPerSec}px`;
    if (transportCurrent) transportCurrent.textContent = fmtTimecode(playhead, true);
    syncPreviewAtPlayhead();
  }

  // --- Live Canvas & Audio Preview Sync ---
  function updateStageAspectClass() {
    if (!previewStageBox) return;
    previewStageBox.classList.remove("aspect-video", "aspect-[9/16]", "aspect-square");
    if (project.aspect_ratio === "9:16") {
      previewStageBox.classList.add("aspect-[9/16]");
      previewStageBox.style.maxWidth = "340px";
    } else if (project.aspect_ratio === "1:1") {
      previewStageBox.classList.add("aspect-square");
      previewStageBox.style.maxWidth = "440px";
    } else {
      previewStageBox.classList.add("aspect-video");
      previewStageBox.style.maxWidth = "";
    }
    document.querySelectorAll(".quick-ratio-btn").forEach((b) => {
      const active = b.dataset.quickRatio === project.aspect_ratio;
      b.className = `quick-ratio-btn rounded-md px-2 py-0.5 transition ${
        active ? "text-cyan-300 bg-slate-800 font-semibold" : "text-slate-400 hover:text-white"
      }`;
    });
    const canvasInfoText = document.getElementById("canvas-info-text");
    if (canvasInfoText) {
      const resLabel = project.resolution === "original" ? "Gốc" : project.resolution.toUpperCase();
      canvasInfoText.textContent = `${project.aspect_ratio} · ${resLabel} · ${project.fps} FPS`;
    }
  }

  let currentLoadedVideoUrl = "";
  let currentLoadedImageUrl = "";
  let currentLoadedAudioUrl = "";
  let currentLoadedAudio2Url = "";

  function syncPreviewAudioTrack(audioEl, items, trackVol, loadedUrl, setLoadedUrl, isLoopingTrack, updateNowPlaying) {
    if (!audioEl) return;
    const activeAud = items.find((it) => playhead >= it.start && playhead < it.start + it.duration);
    if (!activeAud) {
      if (!audioEl.paused) audioEl.pause();
      if (updateNowPlaying && activeNowPlaying) activeNowPlaying.textContent = "Sẵn sàng";
      return;
    }
    const ac = activeAud.clip;
    const asset = findMediaAsset("audio", ac.media_id);
    if (updateNowPlaying && activeNowPlaying) activeNowPlaying.textContent = ac.title;
    if (!asset) return;

    if (loadedUrl !== asset.preview_url) {
      setLoadedUrl(asset.preview_url);
      audioEl.src = asset.preview_url;
      audioEl.load();
    }
    const localOffset = Math.max(0, playhead - activeAud.start);
    const srcDur = ac.source_duration > 0 ? ac.source_duration : (ac.duration || 10);
    const rawTime = ac.trim_start + localOffset * (ac.speed || 1);
    const targetAudTime = isLoopingTrack && srcDur > 0 ? (rawTime % srcDur) : rawTime;
    audioEl.playbackRate = ac.speed || 1.0;

    let vol = isMuted ? 0 : Math.max(0, (ac.volume ?? 1.0) * trackVol);
    if (ac.fade_in > 0 && localOffset < ac.fade_in) vol *= localOffset / ac.fade_in;
    else if (ac.fade_out > 0 && activeAud.duration - localOffset < ac.fade_out) {
      vol *= Math.max(0, (activeAud.duration - localOffset) / ac.fade_out);
    }
    audioEl.volume = Math.min(1, Math.max(0, vol));

    if (Math.abs((audioEl.currentTime || 0) - targetAudTime) > 0.35) {
      try {
        audioEl.currentTime = targetAudTime;
      } catch {
        // ignore before metadata
      }
    }
    if (isPlaying && audioEl.paused) audioEl.play().catch(() => {});
    else if (!isPlaying && !audioEl.paused) audioEl.pause();
  }

  function syncPreviewAtPlayhead() {
    updateStageAspectClass();

    const visItems = getEffectiveVisualClips();
    const activeVis = visItems.find((it) => playhead >= it.start && playhead < it.start + it.duration) || visItems[visItems.length - 1];

    if (!activeVis) {
      previewVideo.classList.add("hidden");
      previewImage.classList.add("hidden");
      previewEmptyState.classList.remove("hidden");
      if (!previewVideo.paused) previewVideo.pause();
    } else {
      previewEmptyState.classList.add("hidden");
      const vc = activeVis.clip;
      const asset = findMediaAsset(vc.media_type, vc.media_id);
      const localOffset = Math.max(0, playhead - activeVis.start);

      let opacity = 1.0;
      if (vc.fade_in > 0 && localOffset < vc.fade_in) {
        opacity = Math.max(0, localOffset / vc.fade_in);
      } else if (vc.fade_out > 0 && activeVis.duration - localOffset < vc.fade_out) {
        opacity = Math.max(0, (activeVis.duration - localOffset) / vc.fade_out);
      }

      const presetObj = FILTER_PRESETS.find((f) => f.id === (vc.filter_preset || "none"));
      const presetCss = presetObj?.css || "";
      const cssFilter = `${presetCss} brightness(${1 + (vc.brightness || 0)}) contrast(${vc.contrast || 1}) saturate(${vc.saturation || 1})`.trim();
      const cssTransform = `scale(${vc.scale || 1}) scaleX(${vc.flip_h ? -1 : 1})`;
      const objFitClass = vc.fit_mode === "cover" ? "object-cover" : "object-contain";

      if (vc.media_type === "image" && asset) {
        previewVideo.classList.add("hidden");
        if (!previewVideo.paused) previewVideo.pause();
        previewImage.classList.remove("hidden");
        previewImage.className = `h-full w-full ${objFitClass}`;
        previewImage.style.filter = cssFilter;
        previewImage.style.transform = cssTransform;
        previewImage.style.opacity = String(opacity);
        if (currentLoadedImageUrl !== asset.preview_url) {
          currentLoadedImageUrl = asset.preview_url;
          previewImage.src = asset.preview_url;
        }
      } else if (vc.media_type === "video" && asset) {
        previewImage.classList.add("hidden");
        previewVideo.classList.remove("hidden");
        previewVideo.className = `h-full w-full ${objFitClass}`;
        previewVideo.style.filter = cssFilter;
        previewVideo.style.transform = cssTransform;
        previewVideo.style.opacity = String(opacity);
        if (currentLoadedVideoUrl !== asset.preview_url) {
          currentLoadedVideoUrl = asset.preview_url;
          previewVideo.src = asset.preview_url;
          previewVideo.load();
        }
        previewVideo.playbackRate = vc.speed || 1.0;
        const visTrackVol = Number(project.visual_track_volume ?? 0);
        if (isMuted || visTrackVol <= 0.001) {
          previewVideo.muted = true;
          previewVideo.volume = 0;
        } else {
          previewVideo.muted = false;
          previewVideo.volume = Math.min(1, Math.max(0, visTrackVol));
        }
        const srcDur = vc.source_duration > 0 ? vc.source_duration : 10;
        const targetVideoTime = vc.trim_start + ((localOffset * (vc.speed || 1)) % srcDur);
        if (Math.abs((previewVideo.currentTime || 0) - targetVideoTime) > 0.35) {
          try {
            previewVideo.currentTime = targetVideoTime;
          } catch {
            // ignore before metadata
          }
        }
        if (isPlaying && previewVideo.paused) previewVideo.play().catch(() => {});
        else if (!isPlaying && !previewVideo.paused) previewVideo.pause();
      }
    }

    // 2. Interactive Draggable Text Overlay Layer
    const activeTexts = project.text_clips.filter(
      (tc) => playhead >= tc.start_time && playhead <= tc.start_time + tc.duration
    );
    if (previewTextLayer) {
      previewTextLayer.innerHTML = activeTexts
        .map((tc) => {
          const xPct = tc.x_pct ?? 50;
          const yPct = tc.y_pct ?? (tc.position === "top" ? 10 : tc.position === "center" ? 50 : 88);
          const scaledPreviewPx = Math.max(12, Math.round((tc.font_size || 44) * 0.42));
          const sel = selectedRef?.track === "text" && selectedRef.id === tc.id;
          return `
            <div data-canvas-text="${tc.id}"
                 class="pointer-events-auto cursor-move absolute px-3 py-1.5 rounded-lg font-semibold leading-snug shadow whitespace-nowrap select-none ${
                   sel ? "ring-2 ring-cyan-400" : "hover:ring-1 hover:ring-white/40"
                 }"
                 style="left:${xPct}%;top:${yPct}%;transform:translate(-${xPct}%,-${yPct}%);color:${escapeHtml(tc.color)};font-size:${scaledPreviewPx}px;background:rgba(0,0,0,${tc.bg_opacity ?? 0.55})">
              ${escapeHtml(tc.text)}
            </div>`;
        })
        .join("");
    }

    // 3. Audio Tracks (A1 & A2)
    syncPreviewAudioTrack(
      previewAudio,
      getAudioClipsWithOffsets(),
      Number(project.audio_track_volume ?? 1.0),
      currentLoadedAudioUrl,
      (u) => { currentLoadedAudioUrl = u; },
      false,
      true
    );
    syncPreviewAudioTrack(
      previewAudio2,
      getEffectiveAudio2Clips(),
      Number(project.audio2_track_volume ?? 1.0),
      currentLoadedAudio2Url,
      (u) => { currentLoadedAudio2Url = u; },
      Boolean(project.auto_fit_audio2),
      false
    );
  }

  function startPlayback() {
    const total = getProjectTotalDuration();
    if (total <= 0) {
      window.showToast("Timeline đang trống.", "warning");
      return;
    }
    if (playhead >= total) playhead = 0;
    isPlaying = true;
    btnPlayPause.innerHTML = '<i class="fa-solid fa-pause text-xs"></i>';
    lastFrameTs = performance.now();
    syncPreviewAtPlayhead();

    function tick(now) {
      if (!isPlaying) return;
      const dt = (now - lastFrameTs) / 1000;
      lastFrameTs = now;
      playhead += dt;
      const tot = getProjectTotalDuration();
      if (playhead >= tot) {
        playhead = tot;
        stopPlayback();
        updatePlayheadUI();
        return;
      }
      updatePlayheadUI();
      rafId = requestAnimationFrame(tick);
    }
    rafId = requestAnimationFrame(tick);
  }

  function stopPlayback() {
    isPlaying = false;
    btnPlayPause.innerHTML = '<i class="fa-solid fa-play text-xs ml-0.5"></i>';
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
    if (!previewVideo.paused) previewVideo.pause();
    if (!previewAudio.paused) previewAudio.pause();
    if (previewAudio2 && !previewAudio2.paused) previewAudio2.pause();
  }

  // --- Inspector Rendering ---
  function renderInspector() {
    if (!inspectorBody) return;
    if (!selectedRef) {
      inspectorTitle.textContent = "Cài đặt Dự án";
      btnDeselectClip.classList.add("hidden");
      const ratioLabels = {
        "16:9": "Ngang · YouTube",
        "9:16": "Dọc · TikTok",
        "1:1": "Vuông",
      };
      inspectorBody.innerHTML = `
        <div class="space-y-3.5">
          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/75 p-3 space-y-2.5">
            <label class="block text-[11px] font-semibold text-slate-300">Khung hình video</label>
            <div class="grid grid-cols-3 gap-1.5">
              ${["16:9", "9:16", "1:1"]
                .map(
                  (r) => `
                <button type="button" data-set-ratio="${r}"
                        class="rounded-xl border py-2 px-1 text-center transition ${
                          project.aspect_ratio === r
                            ? "border-cyan-400 bg-cyan-500/20 text-cyan-200 font-semibold shadow-sm"
                            : "border-white/[0.08] bg-slate-900/70 text-slate-400 hover:text-white hover:border-slate-600"
                        }">
                  <span class="block font-mono text-xs">${r}</span>
                  <span class="block text-[9px] opacity-80 mt-0.5">${ratioLabels[r] || ""}</span>
                </button>`
                )
                .join("")}
            </div>
          </div>

          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/75 p-3 space-y-2.5">
            <div>
              <label class="mb-1.5 block text-[11px] font-semibold text-slate-300">Chất lượng xuất video</label>
              <select id="insp-resolution" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-3 py-2 text-white focus:border-cyan-400/60 focus:outline-none">
                <option value="original" ${project.resolution === "original" ? "selected" : ""}>Giữ nguyên gốc (Nhanh nhất)</option>
                <option value="720p" ${project.resolution === "720p" ? "selected" : ""}>720p HD</option>
                <option value="1080p" ${project.resolution === "1080p" ? "selected" : ""}>1080p Full HD</option>
                <option value="1440p" ${project.resolution === "1440p" ? "selected" : ""}>1440p 2K Nét cao</option>
              </select>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="mb-1 block text-[11px] text-slate-400">Độ mượt (FPS)</label>
                <select id="insp-fps" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white">
                  <option value="30" ${project.fps === 30 ? "selected" : ""}>30 FPS</option>
                  <option value="60" ${project.fps === 60 ? "selected" : ""}>60 FPS</option>
                </select>
              </div>
              <div>
                <label class="mb-1 block text-[11px] text-slate-400">Chất lượng nhạc</label>
                <select id="insp-bitrate" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white">
                  <option value="320k" ${project.audio_bitrate === "320k" ? "selected" : ""}>320 kbps (Cao)</option>
                  <option value="256k" ${project.audio_bitrate === "256k" ? "selected" : ""}>256 kbps</option>
                  <option value="192k" ${project.audio_bitrate === "192k" ? "selected" : ""}>192 kbps</option>
                </select>
              </div>
            </div>
          </div>

          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/75 p-3.5 text-[11px] text-slate-300 space-y-2">
            <p class="font-bold text-slate-100 flex items-center gap-1.5"><i class="fa-regular fa-lightbulb text-amber-300"></i> Mẹo thao tác nhanh</p>
            <div class="flex items-center justify-between gap-2"><span>Phát / Tạm dừng</span><span class="studio-kbd">Space</span></div>
            <div class="flex items-center justify-between gap-2"><span>Cắt đôi tại vạch phát</span><span class="studio-kbd">B</span></div>
            <div class="flex items-center justify-between gap-2"><span>Thu phóng dòng thời gian</span><span class="studio-kbd">Ctrl + Lăn</span></div>
            <div class="flex items-center justify-between gap-2"><span>Hoàn tác / Làm lại</span><span><span class="studio-kbd">Ctrl+Z</span> <span class="studio-kbd">Ctrl+Y</span></span></div>
            <div class="flex items-center justify-between gap-2"><span>Nhân đôi / Xóa clip</span><span><span class="studio-kbd">Ctrl+D</span> <span class="studio-kbd">Del</span></span></div>
            <p class="pt-1 text-[10px] text-slate-400 border-t border-white/[0.06]">Mẹo: Bấm chọn trực tiếp 1 clip ở bên dưới để chỉnh âm lượng, tốc độ, màu sắc hoặc cắt độ dài.</p>
          </div>
        </div>`;
      return;
    }

    btnDeselectClip.classList.remove("hidden");

    if (selectedRef.track === "visual") {
      const vc = project.visual_clips.find((c) => c.id === selectedRef.id);
      if (!vc) {
        selectedRef = null;
        renderInspector();
        return;
      }
      inspectorTitle.textContent = vc.media_type === "image" ? "Chỉnh Ảnh Nền" : "Chỉnh Video Nền";
      inspectorBody.innerHTML = `
        <div class="space-y-3">
          <div class="rounded-xl border border-white/[0.08] bg-[#0b0e14]/85 px-3 py-2 font-medium text-white truncate flex items-center gap-2">
            <i class="text-xs ${vc.media_type === "image" ? "fa-regular fa-image text-teal-400" : "fa-solid fa-film text-indigo-400"}"></i>
            <span class="truncate">${escapeHtml(vc.title)}</span>
          </div>

          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/70 p-3 grid grid-cols-2 gap-2.5">
            <div>
              <label class="mb-1 block text-[11px] text-slate-400">Thời lượng (giây)</label>
              <input id="vc-duration" type="number" step="0.5" min="0.5" value="${vc.duration}" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white font-mono focus:border-cyan-400/50 focus:outline-none" />
            </div>
            <div>
              <label class="mb-1 block text-[11px] text-slate-400">Bắt đầu từ (giây)</label>
              <input id="vc-trim-start" type="number" step="0.5" min="0" value="${vc.trim_start}" ${vc.media_type === "image" ? "disabled" : ""} class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white font-mono disabled:opacity-40 focus:border-cyan-400/50 focus:outline-none" />
            </div>
          </div>

          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/70 p-3 space-y-2.5">
            <p class="font-semibold text-slate-100 flex items-center gap-1.5"><i class="fa-solid fa-up-right-and-down-left-from-center text-cyan-400 text-[11px]"></i> Khung hình &amp; Tốc độ</p>
            <div>
              <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>Phóng to / Thu nhỏ</span><span class="font-mono text-cyan-300">${Math.round((vc.scale || 1) * 100)}%</span></div>
              <input id="vc-scale" type="range" min="0.5" max="2" step="0.05" value="${vc.scale || 1}" class="studio-slider w-full" />
            </div>
            <div class="grid grid-cols-2 gap-2">
              <select id="vc-fit-mode" class="rounded-xl border border-white/[0.08] bg-slate-900 px-2 py-1.5 text-white">
                <option value="contain" ${vc.fit_mode === "contain" ? "selected" : ""}>Vừa khung (Giữ đủ)</option>
                <option value="cover" ${vc.fit_mode === "cover" ? "selected" : ""}>Lấp đầy (Tràn viền)</option>
              </select>
              <button type="button" id="vc-toggle-flip" class="inline-flex items-center justify-center gap-1.5 rounded-xl border ${vc.flip_h ? "border-cyan-400 bg-cyan-500/20 text-cyan-200" : "border-white/[0.08] bg-slate-900 text-slate-300"} py-1.5 hover:border-cyan-400 transition">
                <i class="fa-solid fa-left-right text-[10px]"></i> Lật ngang
              </button>
            </div>
            <div>
              <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>Tốc độ phát</span><span class="font-mono text-indigo-300">${vc.speed}x</span></div>
              <input id="vc-speed" type="range" min="0.5" max="2" step="0.1" value="${vc.speed}" ${vc.media_type === "image" ? "disabled" : ""} class="studio-slider w-full" />
            </div>
          </div>

          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/70 p-3 space-y-2.5">
            <div class="flex items-center justify-between">
              <p class="font-semibold text-slate-100 flex items-center gap-1.5"><i class="fa-solid fa-palette text-cyan-400 text-[11px]"></i> Màu sắc &amp; Ánh sáng</p>
              <button type="button" id="vc-reset-color" class="text-[11px] text-cyan-400 hover:underline"><i class="fa-solid fa-rotate-left text-[10px]"></i> Mặc định</button>
            </div>
            <div>
              <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>Độ sáng</span><span class="font-mono text-slate-200">${vc.brightness}</span></div>
              <input id="vc-brightness" type="range" min="-0.4" max="0.4" step="0.05" value="${vc.brightness}" class="studio-slider w-full" />
            </div>
            <div>
              <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>Tương phản</span><span class="font-mono text-slate-200">${vc.contrast}</span></div>
              <input id="vc-contrast" type="range" min="0.5" max="1.8" step="0.05" value="${vc.contrast}" class="studio-slider w-full" />
            </div>
            <div>
              <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>Độ rực màu</span><span class="font-mono text-slate-200">${vc.saturation}</span></div>
              <input id="vc-saturation" type="range" min="0" max="2" step="0.05" value="${vc.saturation}" class="studio-slider w-full" />
            </div>
          </div>

          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/70 p-3 grid grid-cols-2 gap-2.5">
            <div>
              <label class="mb-1 block text-[11px] text-slate-400">Hiện dần (giây)</label>
              <input id="vc-fade-in" type="number" step="0.5" min="0" max="10" value="${vc.fade_in}" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white font-mono" />
            </div>
            <div>
              <label class="mb-1 block text-[11px] text-slate-400">Mờ dần (giây)</label>
              <input id="vc-fade-out" type="number" step="0.5" min="0" max="10" value="${vc.fade_out}" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white font-mono" />
            </div>
          </div>

          <div class="flex gap-1.5">
            <button type="button" data-move-clip="-1" class="flex-1 inline-flex items-center justify-center gap-1 rounded-xl border border-white/[0.08] bg-slate-900 py-2 hover:bg-slate-800 transition"><i class="fa-solid fa-arrow-left text-[10px]"></i> Sang trái</button>
            <button type="button" data-move-clip="1" class="flex-1 inline-flex items-center justify-center gap-1 rounded-xl border border-white/[0.08] bg-slate-900 py-2 hover:bg-slate-800 transition">Sang phải <i class="fa-solid fa-arrow-right text-[10px]"></i></button>
            <button type="button" id="insp-delete-selected" class="inline-flex items-center gap-1 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3.5 py-2 text-rose-300 hover:bg-rose-500/25 transition" title="Xóa clip này"><i class="fa-regular fa-trash-can text-[11px]"></i></button>
          </div>
        </div>`;
    } else if (isAudioTrack(selectedRef.track)) {
      const list = getTrackClips(selectedRef.track);
      const ac = list.find((c) => c.id === selectedRef.id);
      if (!ac) {
        selectedRef = null;
        renderInspector();
        return;
      }
      const isTrack2 = selectedRef.track === "audio2";
      inspectorTitle.textContent = isTrack2 ? "Chỉnh Âm Thanh 2" : "Chỉnh Bài Hát";
      const badgeCls = isTrack2 ? "text-teal-200" : "text-emerald-200";
      const valCls = isTrack2 ? "text-teal-300" : "text-emerald-300";
      inspectorBody.innerHTML = `
        <div class="space-y-3">
          <div class="rounded-xl border border-white/[0.08] bg-[#0b0e14]/85 px-3 py-2 font-medium ${badgeCls} truncate flex items-center gap-2"><i class="fa-solid ${isTrack2 ? "fa-wave-square" : "fa-music"} text-[11px]"></i><span class="truncate">${escapeHtml(ac.title)}</span></div>
          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/70 p-3 grid grid-cols-2 gap-2.5">
            <div>
              <label class="mb-1 block text-[11px] text-slate-400">Thời lượng (giây)</label>
              <input id="ac-duration" type="number" step="0.5" min="0.5" value="${ac.duration}" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white font-mono" />
            </div>
            <div>
              <label class="mb-1 block text-[11px] text-slate-400">Bắt đầu từ (giây)</label>
              <input id="ac-trim-start" type="number" step="0.5" min="0" value="${ac.trim_start}" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white font-mono" />
            </div>
          </div>
          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/70 p-3 space-y-2.5">
            <div>
              <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>Âm lượng clip</span><span class="font-mono ${valCls}">${Math.round(ac.volume * 100)}%</span></div>
              <input id="ac-volume" type="range" min="0" max="2" step="0.05" value="${ac.volume}" class="studio-slider w-full" />
            </div>
            <div>
              <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>Tốc độ phát</span><span class="font-mono ${valCls}">${ac.speed}x</span></div>
              <input id="ac-speed" type="range" min="0.5" max="2" step="0.05" value="${ac.speed}" class="studio-slider w-full" />
            </div>
          </div>
          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/70 p-3 grid grid-cols-2 gap-2.5">
            <div>
              <label class="mb-1 block text-[11px] text-slate-400">Nhạc to dần (giây)</label>
              <input id="ac-fade-in" type="number" step="0.5" min="0" max="10" value="${ac.fade_in}" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white font-mono" />
            </div>
            <div>
              <label class="mb-1 block text-[11px] text-slate-400">Nhạc nhỏ dần (giây)</label>
              <input id="ac-fade-out" type="number" step="0.5" min="0" max="10" value="${ac.fade_out}" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white font-mono" />
            </div>
          </div>
          <div class="flex gap-1.5">
            <button type="button" data-move-clip="-1" class="flex-1 inline-flex items-center justify-center gap-1 rounded-xl border border-white/[0.08] bg-slate-900 py-2 hover:bg-slate-800 transition"><i class="fa-solid fa-arrow-left text-[10px]"></i> Lên trước</button>
            <button type="button" data-move-clip="1" class="flex-1 inline-flex items-center justify-center gap-1 rounded-xl border border-white/[0.08] bg-slate-900 py-2 hover:bg-slate-800 transition">Ra sau <i class="fa-solid fa-arrow-right text-[10px]"></i></button>
            <button type="button" id="insp-delete-selected" class="inline-flex items-center gap-1 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3.5 py-2 text-rose-300 hover:bg-rose-500/25 transition" title="Xóa bài hát này"><i class="fa-regular fa-trash-can text-[11px]"></i></button>
          </div>
        </div>`;
    } else if (selectedRef.track === "text") {
      const tc = project.text_clips.find((c) => c.id === selectedRef.id);
      if (!tc) {
        selectedRef = null;
        renderInspector();
        return;
      }
      inspectorTitle.textContent = "Chỉnh Lớp Chữ";
      inspectorBody.innerHTML = `
        <div class="space-y-3">
          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/70 p-3 space-y-2.5">
            <div>
              <label class="mb-1 block text-[11px] text-slate-400">Nội dung chữ (kéo trực tiếp trên khung hình)</label>
              <textarea id="tc-text" rows="2" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white">${escapeHtml(tc.text)}</textarea>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="mb-1 block text-[11px] text-slate-400">Xuất hiện lúc (giây)</label>
                <input id="tc-start" type="number" step="0.5" min="0" value="${tc.start_time}" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white font-mono" />
              </div>
              <div>
                <label class="mb-1 block text-[11px] text-slate-400">Hiển thị (giây)</label>
                <input id="tc-duration" type="number" step="0.5" min="0.5" value="${tc.duration}" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2.5 py-1.5 text-white font-mono" />
              </div>
            </div>
          </div>
          <div class="rounded-2xl border border-white/[0.07] bg-[#0b0e14]/70 p-3 space-y-2.5">
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="mb-1 block text-[11px] text-slate-400">Vị trí nhanh</label>
                <select id="tc-position" class="w-full rounded-xl border border-white/[0.08] bg-slate-900 px-2 py-1.5 text-white">
                  <option value="top" ${tc.position === "top" ? "selected" : ""}>Phía trên</option>
                  <option value="center" ${tc.position === "center" ? "selected" : ""}>Chính giữa</option>
                  <option value="bottom" ${tc.position === "bottom" ? "selected" : ""}>Phía dưới</option>
                </select>
              </div>
              <div>
                <label class="mb-1 block text-[11px] text-slate-400">Màu chữ</label>
                <input id="tc-color" type="color" value="${tc.color}" class="h-8 w-full rounded-xl border border-white/[0.08] bg-slate-900 cursor-pointer" />
              </div>
            </div>
            <div>
              <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>Cỡ chữ</span><span class="font-mono text-amber-300">${tc.font_size}px</span></div>
              <input id="tc-font-size" type="range" min="18" max="100" step="2" value="${tc.font_size}" class="studio-slider w-full" />
            </div>
            <div>
              <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>Nền mờ sau chữ</span><span class="font-mono text-amber-300">${Math.round(tc.bg_opacity * 100)}%</span></div>
              <input id="tc-bg-opacity" type="range" min="0" max="0.9" step="0.05" value="${tc.bg_opacity}" class="studio-slider w-full" />
            </div>
          </div>
          <button type="button" id="insp-delete-selected" class="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/15 py-2 text-rose-300 hover:bg-rose-500/25 transition">
            <i class="fa-regular fa-trash-can"></i> Xóa lớp chữ
          </button>
        </div>`;
    }
  }

  function applyTrackVolumeHeader(sliderEl, labelEl, btnEl, iconEl, vol, activeColorCls, mutedColorCls) {
    if (sliderEl) sliderEl.value = String(vol);
    const muted = vol <= 0.001;
    if (labelEl) {
      labelEl.textContent = `${Math.round(vol * 100)}%`;
      labelEl.className = `font-mono text-[10px] w-8 text-right ${muted ? mutedColorCls : activeColorCls}`;
    }
    if (iconEl && btnEl) {
      iconEl.className = muted
        ? "fa-solid fa-volume-xmark text-[10px]"
        : vol < 0.5
          ? "fa-solid fa-volume-low text-[10px]"
          : "fa-solid fa-volume-high text-[10px]";
      btnEl.className = `h-5 w-5 rounded flex items-center justify-center hover:bg-white/[0.08] transition ${
        muted ? mutedColorCls : activeColorCls
      }`;
    }
  }

  function syncTrackVolumeUI() {
    const vVol = Math.min(2, Math.max(0, Number(project.visual_track_volume ?? 0)));
    const aVol = Math.min(2, Math.max(0, Number(project.audio_track_volume ?? 1.0)));
    const a2Vol = Math.min(2, Math.max(0, Number(project.audio2_track_volume ?? 1.0)));

    applyTrackVolumeHeader(trackVolVisual, trackVolVisualLabel, btnTrackMuteVisual, iconTrackMuteVisual, vVol, "text-indigo-300", "text-slate-400");
    applyTrackVolumeHeader(trackVolAudio, trackVolAudioLabel, btnTrackMuteAudio, iconTrackMuteAudio, aVol, "text-emerald-300", "text-rose-400");
    applyTrackVolumeHeader(trackVolAudio2, trackVolAudio2Label, btnTrackMuteAudio2, iconTrackMuteAudio2, a2Vol, "text-teal-300", "text-rose-400");
  }

  function renderAll() {
    updateRailTabStyles();
    renderMediaBin();
    syncTrackVolumeUI();
    renderTimeline();
    renderInspector();
  }

  // --- Clip Actions ---
  function splitClipAtPlayhead() {
    let target = selectedRef;
    if (!target) {
      const audUnder = getAudioClipsWithOffsets().find((it) => playhead > it.start + 0.2 && playhead < it.start + it.duration - 0.2);
      if (audUnder) target = { track: "audio", id: audUnder.clip.id };
      else {
        const aud2Under = getEffectiveAudio2Clips().find((it) => playhead > it.start + 0.2 && playhead < it.start + it.duration - 0.2);
        if (aud2Under) target = { track: "audio2", id: aud2Under.clip.id };
        else {
          const visUnder = getEffectiveVisualClips().find((it) => playhead > it.start + 0.2 && playhead < it.start + it.duration - 0.2);
          if (visUnder) target = { track: "visual", id: visUnder.clip.id };
        }
      }
    }
    if (!target) {
      window.showToast("Đặt Playhead vào giữa 1 clip để cắt.", "warning");
      return;
    }

    pushHistory();
    if (isAudioTrack(target.track)) {
      const list = getTrackClips(target.track);
      const items = target.track === "audio2" ? getEffectiveAudio2Clips() : getAudioClipsWithOffsets();
      const idx = items.findIndex((it) => it.clip.id === target.id);
      if (idx === -1) return;
      const item = items[idx];
      const offset = playhead - item.start;
      if (offset <= 0.2 || offset >= item.duration - 0.2) {
        historyStack.pop();
        updateHistoryButtons();
        window.showToast("Playhead nằm quá sát mép clip.", "warning");
        return;
      }
      const orig = item.clip;
      const leftClip = { ...orig, duration: Number(offset.toFixed(2)) };
      const rightClip = {
        ...orig,
        id: uid(target.track === "audio2" ? "aud2" : "aud"),
        trim_start: Number((orig.trim_start + offset * orig.speed).toFixed(2)),
        duration: Number((item.duration - offset).toFixed(2)),
      };
      list.splice(idx, 1, leftClip, rightClip);
      selectedRef = { track: target.track, id: rightClip.id };
    } else if (target.track === "visual") {
      const items = getEffectiveVisualClips();
      const idx = items.findIndex((it) => it.clip.id === target.id);
      if (idx === -1) return;
      const item = items[idx];
      const offset = playhead - item.start;
      if (offset <= 0.2 || offset >= item.duration - 0.2) {
        historyStack.pop();
        updateHistoryButtons();
        window.showToast("Playhead nằm quá sát mép clip.", "warning");
        return;
      }
      const orig = item.clip;
      const leftClip = { ...orig, duration: Number(offset.toFixed(2)) };
      const rightClip = {
        ...orig,
        id: uid("vis"),
        trim_start: orig.media_type === "video" ? Number((orig.trim_start + offset * orig.speed).toFixed(2)) : 0,
        duration: Number((item.duration - offset).toFixed(2)),
      };
      project.visual_clips.splice(idx, 1, leftClip, rightClip);
      selectedRef = { track: "visual", id: rightClip.id };
    } else if (target.track === "text") {
      const idx = project.text_clips.findIndex((t) => t.id === target.id);
      if (idx === -1) return;
      const orig = project.text_clips[idx];
      const offset = playhead - orig.start_time;
      if (offset <= 0.2 || offset >= orig.duration - 0.2) {
        historyStack.pop();
        updateHistoryButtons();
        window.showToast("Playhead nằm quá sát mép lớp chữ.", "warning");
        return;
      }
      const left = { ...orig, duration: Number(offset.toFixed(2)) };
      const right = {
        ...orig,
        id: uid("txt"),
        start_time: Number((orig.start_time + offset).toFixed(2)),
        duration: Number((orig.duration - offset).toFixed(2)),
      };
      project.text_clips.splice(idx, 1, left, right);
      selectedRef = { track: "text", id: right.id };
    }

    saveProject();
    renderTimeline();
    renderInspector();
    window.showToast("Đã cắt clip tại Playhead!", "success");
  }

  function duplicateSelectedClip() {
    if (!selectedRef) {
      window.showToast("Hãy chọn 1 clip để nhân đôi.", "warning");
      return;
    }
    pushHistory();
    if (selectedRef.track === "visual") {
      const idx = project.visual_clips.findIndex((c) => c.id === selectedRef.id);
      if (idx !== -1) {
        const copy = { ...cloneObj(project.visual_clips[idx]), id: uid("vis") };
        project.visual_clips.splice(idx + 1, 0, copy);
        selectedRef = { track: "visual", id: copy.id };
      }
    } else if (isAudioTrack(selectedRef.track)) {
      const list = getTrackClips(selectedRef.track);
      const idx = list.findIndex((c) => c.id === selectedRef.id);
      if (idx !== -1) {
        const copy = { ...cloneObj(list[idx]), id: uid(selectedRef.track === "audio2" ? "aud2" : "aud") };
        list.splice(idx + 1, 0, copy);
        selectedRef = { track: selectedRef.track, id: copy.id };
      }
    } else if (selectedRef.track === "text") {
      const idx = project.text_clips.findIndex((c) => c.id === selectedRef.id);
      if (idx !== -1) {
        const orig = project.text_clips[idx];
        const copy = { ...cloneObj(orig), id: uid("txt"), start_time: Number((orig.start_time + orig.duration).toFixed(2)) };
        project.text_clips.splice(idx + 1, 0, copy);
        selectedRef = { track: "text", id: copy.id };
      }
    }
    saveProject();
    renderTimeline();
    renderInspector();
    window.showToast("Đã nhân đôi clip!", "success");
  }

  function deleteSelectedClip() {
    if (!selectedRef) return;
    pushHistory();
    if (selectedRef.track === "visual") {
      project.visual_clips = project.visual_clips.filter((c) => c.id !== selectedRef.id);
    } else if (selectedRef.track === "audio") {
      project.audio_clips = project.audio_clips.filter((c) => c.id !== selectedRef.id);
    } else if (selectedRef.track === "audio2") {
      project.audio2_clips = (project.audio2_clips || []).filter((c) => c.id !== selectedRef.id);
    } else if (selectedRef.track === "text") {
      project.text_clips = project.text_clips.filter((c) => c.id !== selectedRef.id);
    }
    selectedRef = null;
    saveProject();
    renderTimeline();
    renderInspector();
  }

  function computeChaptersText() {
    const total = getTotalAudioDuration();
    let cur = 0;
    return project.audio_clips
      .map((ac) => {
        const line = `${fmtChapterTs(cur, total)} - ${ac.title}`;
        cur += ac.duration;
        return line;
      })
      .join("\n");
  }

  // --- Rail & Drawer Events ---
  document.querySelectorAll(".bin-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeBinTab = btn.dataset.binTab;
      updateRailTabStyles();
      renderMediaBin();
    });
  });

  document.querySelectorAll(".media-sub-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeMediaSub = btn.dataset.mediaSub;
      updateRailTabStyles();
      renderMediaBin();
    });
  });

  if (binSearchInput) {
    binSearchInput.addEventListener("input", () => {
      binSearchQuery = binSearchInput.value;
      renderMediaBin();
    });
  }

  if (binContent) {
    binContent.addEventListener("click", async (e) => {
      const auditionBtn = e.target.closest("[data-audition-id]");
      const delMedia = e.target.closest("[data-del-media]");
      const addAud = e.target.closest("[data-add-audio]");
      const addAud2 = e.target.closest("[data-add-audio2]");
      const addVid = e.target.closest("[data-add-video]");
      const addImg = e.target.closest("[data-add-image]");
      const jumpUp = e.target.closest("[data-jump-upload]");
      const addTxtBtn = e.target.closest("#btn-add-text-clip");
      const presetTxt = e.target.closest("[data-preset-text]");
      const filterBtn = e.target.closest("[data-apply-filter]");

      if (auditionBtn) {
        const id = auditionBtn.dataset.auditionId;
        const url = auditionBtn.dataset.auditionUrl;
        if (auditioningId === id && !auditionAudio.paused) {
          auditionAudio.pause();
          auditioningId = null;
        } else {
          stopPlayback();
          auditionAudio.src = url;
          auditioningId = id;
          auditionAudio.onended = () => {
            auditioningId = null;
            renderMediaBin();
          };
          auditionAudio.play().catch(() => {});
        }
        renderMediaBin();
        return;
      }

      if (delMedia) {
        const kind = delMedia.dataset.delMedia;
        const fileId = delMedia.dataset.fileId;
        const filename = delMedia.dataset.filename;
        if (!confirm(`Xóa tệp "${filename}" khỏi thư viện?`)) return;
        try {
          const res = await fetch(`/api/media/${kind}?file_id=${encodeURIComponent(fileId)}`, { method: "DELETE" });
          const data = await res.json();
          if (!res.ok) {
            window.showToast(data.detail || "Không thể xóa tệp.", "error");
            return;
          }
          const stateRes = await fetch("/api/media/state");
          if (stateRes.ok) library = await stateRes.json();
          if (reconcileProjectWithLibrary(project)) {
            if (
              selectedRef &&
              ((selectedRef.track === "visual" && !project.visual_clips.some((c) => c.id === selectedRef.id)) ||
                (selectedRef.track === "audio" && !project.audio_clips.some((c) => c.id === selectedRef.id)) ||
                (selectedRef.track === "audio2" && !(project.audio2_clips || []).some((c) => c.id === selectedRef.id)))
            ) {
              selectedRef = null;
            }
            saveProject();
            renderTimeline();
            renderInspector();
            syncPreviewAtPlayhead();
          }
          renderMediaBin();
          window.showToast(data.message || "Đã xóa tệp.", "success");
        } catch {
          window.showToast("Lỗi mạng khi xóa tệp.", "error");
        }
      } else if (addAud || addAud2) {
        const targetTrack = addAud2 ? "audio2" : "audio";
        const mediaId = addAud2 ? addAud2.dataset.addAudio2 : addAud.dataset.addAudio;
        const asset = findMediaAsset("audio", mediaId);
        if (asset) {
          pushHistory();
          const clip = makeAudioClipFromTrack(asset);
          if (targetTrack === "audio2") clip.id = uid("aud2");
          getTrackClips(targetTrack).push(clip);
          selectedRef = { track: targetTrack, id: clip.id };
          saveProject();
          renderTimeline();
          renderInspector();
          syncPreviewAtPlayhead();
        }
      } else if (addVid) {
        const asset = findMediaAsset("video", addVid.dataset.addVideo);
        if (asset) {
          pushHistory();
          const clip = makeVisualClipFromAsset("video", asset);
          project.visual_clips.push(clip);
          selectedRef = { track: "visual", id: clip.id };
          saveProject();
          renderTimeline();
          renderInspector();
        }
      } else if (addImg) {
        const asset = findMediaAsset("image", addImg.dataset.addImage);
        if (asset) {
          pushHistory();
          const clip = makeVisualClipFromAsset("image", asset);
          project.visual_clips.push(clip);
          selectedRef = { track: "visual", id: clip.id };
          saveProject();
          renderTimeline();
          renderInspector();
        }
      } else if (jumpUp) {
        activeBinTab = "upload";
        updateRailTabStyles();
        renderMediaBin();
      } else if (addTxtBtn) {
        pushHistory();
        const val = document.getElementById("new-text-input")?.value?.trim() || "VibeCut Studio";
        const tc = {
          id: uid("txt"),
          text: val,
          start_time: Number(playhead.toFixed(2)),
          duration: 8,
          position: "bottom",
          x_pct: 50,
          y_pct: 88,
          font_size: 44,
          color: "#ffffff",
          bg_opacity: 0.55,
        };
        project.text_clips.push(tc);
        selectedRef = { track: "text", id: tc.id };
        saveProject();
        renderTimeline();
        renderInspector();
      } else if (presetTxt) {
        pushHistory();
        const tc = {
          id: uid("txt"),
          text: presetTxt.dataset.presetText,
          start_time: Number(playhead.toFixed(2)),
          duration: 10,
          position: "center",
          x_pct: Number(presetTxt.dataset.presetX || 50),
          y_pct: Number(presetTxt.dataset.presetY || 50),
          font_size: Number(presetTxt.dataset.presetSize || 44),
          color: presetTxt.dataset.presetColor || "#ffffff",
          bg_opacity: 0.6,
        };
        project.text_clips.push(tc);
        selectedRef = { track: "text", id: tc.id };
        saveProject();
        renderTimeline();
        renderInspector();
      } else if (filterBtn) {
        if (!project.visual_clips.length) {
          window.showToast("Hãy thêm ít nhất 1 video hoặc ảnh trước khi áp bộ lọc.", "warning");
          return;
        }
        pushHistory();
        const presetId = filterBtn.dataset.applyFilter;
        if (selectedRef?.track === "visual") {
          const vc = project.visual_clips.find((c) => c.id === selectedRef.id);
          if (vc) vc.filter_preset = presetId;
        } else {
          project.visual_clips.forEach((vc) => {
            vc.filter_preset = presetId;
          });
        }
        saveProject();
        renderMediaBin();
        syncPreviewAtPlayhead();
        window.showToast("Đã áp dụng bộ lọc màu!", "success");
      }
    });

    binContent.addEventListener("dblclick", (e) => {
      const dblVid = e.target.closest("[data-dbl-video]");
      const dblImg = e.target.closest("[data-dbl-image]");
      const dblAud = e.target.closest("[data-dbl-audio]");
      if (dblVid && !e.target.closest("button")) {
        const asset = findMediaAsset("video", dblVid.dataset.dblVideo);
        if (asset) {
          pushHistory();
          const clip = makeVisualClipFromAsset("video", asset);
          project.visual_clips.push(clip);
          selectedRef = { track: "visual", id: clip.id };
          saveProject();
          renderTimeline();
          renderInspector();
        }
      } else if (dblImg && !e.target.closest("button")) {
        const asset = findMediaAsset("image", dblImg.dataset.dblImage);
        if (asset) {
          pushHistory();
          const clip = makeVisualClipFromAsset("image", asset);
          project.visual_clips.push(clip);
          selectedRef = { track: "visual", id: clip.id };
          saveProject();
          renderTimeline();
          renderInspector();
        }
      } else if (dblAud && !e.target.closest("button")) {
        const asset = findMediaAsset("audio", dblAud.dataset.dblAudio);
        if (asset) {
          pushHistory();
          const clip = makeAudioClipFromTrack(asset);
          project.audio_clips.push(clip);
          selectedRef = { track: "audio", id: clip.id };
          saveProject();
          renderTimeline();
          renderInspector();
        }
      }
    });
  }

  // --- Interactive Canvas Text Dragging ---
  let canvasTextDrag = null;
  previewTextLayer?.addEventListener("mousedown", (e) => {
    const txtEl = e.target.closest("[data-canvas-text]");
    if (!txtEl) return;
    e.stopPropagation();
    const id = txtEl.dataset.canvasText;
    const tc = project.text_clips.find((c) => c.id === id);
    if (!tc) return;
    pushHistory();
    selectedRef = { track: "text", id };
    const rect = previewStageBox.getBoundingClientRect();
    canvasTextDrag = { id, rect, startX: e.clientX, startY: e.clientY, origXPct: tc.x_pct ?? 50, origYPct: tc.y_pct ?? 88 };
    canvasCenterGuide?.classList.remove("hidden");
    renderTimeline();
    renderInspector();
  });

  // --- Timeline Scrub, Edge Trim, Move Text & Drag-Reorder ---
  let dragState = null;

  timelineCanvas.addEventListener("mousedown", (e) => {
    const resizeEl = e.target.closest("[data-resize-clip]");
    const clipEl = e.target.closest(".clip-block");

    if (resizeEl) {
      e.preventDefault();
      const track = resizeEl.dataset.resizeClip;
      const id = resizeEl.dataset.clipId;
      selectedRef = { track, id };
      pushHistory();

      const list = getTrackClips(track);
      const clip = list.find((c) => c.id === id);
      if (clip) {
        dragState = { type: "resize-clip", track, id, startX: e.clientX, origDuration: clip.duration };
      }
      renderTimeline();
      renderInspector();
      return;
    }

    if (clipEl) {
      const track = clipEl.dataset.track;
      const id = clipEl.dataset.clipId;
      selectedRef = { track, id };
      if (track === "text") {
        const tc = project.text_clips.find((c) => c.id === id);
        if (tc) {
          pushHistory();
          dragState = { type: "move-text", id, startX: e.clientX, origStart: tc.start_time };
        }
      }
      renderTimeline();
      renderInspector();
      return;
    }
  });

  // HTML5 Drag & Drop Reorder for V1 and A1
  let draggingReorder = null;
  timelineCanvas.addEventListener("dragstart", (e) => {
    const clipEl = e.target.closest(".clip-block[draggable='true']");
    if (!clipEl) return;
    draggingReorder = { track: clipEl.dataset.track, id: clipEl.dataset.clipId };
    e.dataTransfer.effectAllowed = "move";
  });

  timelineCanvas.addEventListener("dragover", (e) => {
    if (!draggingReorder) return;
    const targetClip = e.target.closest(`.clip-block[data-track="${draggingReorder.track}"]`);
    document.querySelectorAll(".drag-over-target").forEach((el) => el.classList.remove("drag-over-target"));
    if (targetClip && targetClip.dataset.clipId !== draggingReorder.id) {
      e.preventDefault();
      targetClip.classList.add("drag-over-target");
    }
  });

  timelineCanvas.addEventListener("drop", (e) => {
    if (!draggingReorder) return;
    e.preventDefault();
    document.querySelectorAll(".drag-over-target").forEach((el) => el.classList.remove("drag-over-target"));
    const targetClip = e.target.closest(`.clip-block[data-track="${draggingReorder.track}"]`);
    if (!targetClip || targetClip.dataset.clipId === draggingReorder.id) return;

    const list = getTrackClips(draggingReorder.track);
    const fromIdx = list.findIndex((c) => c.id === draggingReorder.id);
    const toIdx = list.findIndex((c) => c.id === targetClip.dataset.clipId);
    if (fromIdx !== -1 && toIdx !== -1) {
      pushHistory();
      const [moved] = list.splice(fromIdx, 1);
      list.splice(toIdx, 0, moved);
      saveProject();
      renderTimeline();
      renderInspector();
    }
    draggingReorder = null;
  });

  timelineCanvas.addEventListener("dragend", () => {
    draggingReorder = null;
    document.querySelectorAll(".drag-over-target").forEach((el) => el.classList.remove("drag-over-target"));
  });

  function seekFromPointerEvent(e) {
    const rect = timelineCanvas.getBoundingClientRect();
    const x = Math.max(0, e.clientX - rect.left);
    const total = Math.max(0, getProjectTotalDuration());
    playhead = Math.min(total, x / pxPerSec);
    updatePlayheadUI();
  }

  timelineRuler.addEventListener("mousedown", (e) => {
    stopPlayback();
    seekFromPointerEvent(e);
    dragState = { type: "scrub" };
  });

  playheadHandle?.addEventListener("mousedown", (e) => {
    e.stopPropagation();
    stopPlayback();
    dragState = { type: "scrub" };
  });

  window.addEventListener("mousemove", (e) => {
    if (canvasTextDrag) {
      const tc = project.text_clips.find((c) => c.id === canvasTextDrag.id);
      if (tc) {
        const dxPct = ((e.clientX - canvasTextDrag.startX) / canvasTextDrag.rect.width) * 100;
        const dyPct = ((e.clientY - canvasTextDrag.startY) / canvasTextDrag.rect.height) * 100;
        let nx = Math.min(96, Math.max(4, canvasTextDrag.origXPct + dxPct));
        let ny = Math.min(94, Math.max(6, canvasTextDrag.origYPct + dyPct));
        // Subtle center magnetic snap
        if (Math.abs(nx - 50) < 2.5) nx = 50;
        if (Math.abs(ny - 50) < 2.5) ny = 50;
        tc.x_pct = Number(nx.toFixed(1));
        tc.y_pct = Number(ny.toFixed(1));
        syncPreviewAtPlayhead();
      }
      return;
    }

    if (!dragState) return;
    if (dragState.type === "scrub") {
      seekFromPointerEvent(e);
    } else if (dragState.type === "move-text") {
      const tc = project.text_clips.find((c) => c.id === dragState.id);
      if (tc) {
        const dx = e.clientX - dragState.startX;
        tc.start_time = Math.max(0, Number((dragState.origStart + dx / pxPerSec).toFixed(2)));
        renderTimeline();
        renderInspector();
      }
    } else if (dragState.type === "resize-clip") {
      const list = getTrackClips(dragState.track);
      const clip = list.find((c) => c.id === dragState.id);
      if (clip) {
        const dx = e.clientX - dragState.startX;
        let nextDur = Math.max(0.5, Number((dragState.origDuration + dx / pxPerSec).toFixed(2)));
        if (isAudioTrack(dragState.track) && clip.source_duration > 0) {
          const maxAvail = Math.max(0.5, (clip.source_duration - clip.trim_start) / (clip.speed || 1));
          nextDur = Math.min(nextDur, Number(maxAvail.toFixed(2)));
        }
        clip.duration = nextDur;
        renderTimeline();
        renderInspector();
      }
    }
  });

  window.addEventListener("mouseup", () => {
    if (canvasTextDrag) {
      canvasTextDrag = null;
      canvasCenterGuide?.classList.add("hidden");
      saveProject();
    }
    if (dragState) {
      if (dragState.type !== "scrub") saveProject();
      dragState = null;
    }
  });

  // --- Inspector Events ---
  inspectorBody.addEventListener("input", (e) => {
    const id = e.target.id;
    const val = e.target.value;

    if (!selectedRef) {
      if (id === "insp-resolution") project.resolution = val;
      else if (id === "insp-fps") project.fps = Number(val) || 30;
      else if (id === "insp-bitrate") project.audio_bitrate = val;
      saveProject();
      return;
    }

    if (selectedRef.track === "visual") {
      const vc = project.visual_clips.find((c) => c.id === selectedRef.id);
      if (!vc) return;
      if (id === "vc-duration") vc.duration = Math.max(0.5, Number(val) || 0.5);
      else if (id === "vc-trim-start") vc.trim_start = Math.max(0, Number(val) || 0);
      else if (id === "vc-fit-mode") vc.fit_mode = val;
      else if (id === "vc-scale") vc.scale = Number(val) || 1;
      else if (id === "vc-speed") vc.speed = Number(val) || 1;
      else if (id === "vc-brightness") vc.brightness = Number(val) || 0;
      else if (id === "vc-contrast") vc.contrast = Number(val) || 1;
      else if (id === "vc-saturation") vc.saturation = Number(val) || 1;
      else if (id === "vc-fade-in") vc.fade_in = Math.max(0, Number(val) || 0);
      else if (id === "vc-fade-out") vc.fade_out = Math.max(0, Number(val) || 0);
      saveProject();
      renderTimeline();
      if (e.target.type === "range") renderInspector();
    } else if (isAudioTrack(selectedRef.track)) {
      const ac = getTrackClips(selectedRef.track).find((c) => c.id === selectedRef.id);
      if (!ac) return;
      if (id === "ac-duration") ac.duration = Math.max(0.5, Number(val) || 0.5);
      else if (id === "ac-trim-start") ac.trim_start = Math.max(0, Number(val) || 0);
      else if (id === "ac-volume") ac.volume = Number(val);
      else if (id === "ac-speed") ac.speed = Number(val) || 1;
      else if (id === "ac-fade-in") ac.fade_in = Math.max(0, Number(val) || 0);
      else if (id === "ac-fade-out") ac.fade_out = Math.max(0, Number(val) || 0);
      saveProject();
      renderTimeline();
      if (e.target.type === "range") renderInspector();
    } else if (selectedRef.track === "text") {
      const tc = project.text_clips.find((c) => c.id === selectedRef.id);
      if (!tc) return;
      if (id === "tc-text") tc.text = val || "Text";
      else if (id === "tc-start") tc.start_time = Math.max(0, Number(val) || 0);
      else if (id === "tc-duration") tc.duration = Math.max(0.5, Number(val) || 0.5);
      else if (id === "tc-position") {
        tc.position = val;
        tc.x_pct = 50;
        tc.y_pct = val === "top" ? 10 : val === "center" ? 50 : 88;
      } else if (id === "tc-color") tc.color = val;
      else if (id === "tc-font-size") tc.font_size = Number(val) || 44;
      else if (id === "tc-bg-opacity") tc.bg_opacity = Number(val);
      saveProject();
      renderTimeline();
      if (e.target.type === "range") renderInspector();
    }
  });

  inspectorBody.addEventListener("click", (e) => {
    const ratioBtn = e.target.closest("[data-set-ratio]");
    const moveBtn = e.target.closest("[data-move-clip]");
    const delBtn = e.target.closest("#insp-delete-selected");
    const resetColorBtn = e.target.closest("#vc-reset-color");
    const flipBtn = e.target.closest("#vc-toggle-flip");

    if (resetColorBtn && selectedRef?.track === "visual") {
      const vc = project.visual_clips.find((c) => c.id === selectedRef.id);
      if (vc) {
        pushHistory();
        vc.filter_preset = "none";
        vc.brightness = 0.0;
        vc.contrast = 1.0;
        vc.saturation = 1.0;
        saveProject();
        renderInspector();
        renderMediaBin();
        syncPreviewAtPlayhead();
        window.showToast("Đã đặt lại màu gốc.", "info");
      }
      return;
    }

    if (flipBtn && selectedRef?.track === "visual") {
      const vc = project.visual_clips.find((c) => c.id === selectedRef.id);
      if (vc) {
        pushHistory();
        vc.flip_h = !vc.flip_h;
        saveProject();
        renderInspector();
        syncPreviewAtPlayhead();
      }
      return;
    }

    if (ratioBtn) {
      pushHistory();
      project.aspect_ratio = ratioBtn.dataset.setRatio;
      saveProject();
      renderInspector();
      syncPreviewAtPlayhead();
    } else if (moveBtn && selectedRef) {
      const delta = Number(moveBtn.dataset.moveClip);
      const list = getTrackClips(selectedRef.track);
      const idx = list.findIndex((c) => c.id === selectedRef.id);
      const targetIdx = idx + delta;
      if (idx !== -1 && targetIdx >= 0 && targetIdx < list.length) {
        pushHistory();
        const [item] = list.splice(idx, 1);
        list.splice(targetIdx, 0, item);
        saveProject();
        renderTimeline();
      }
    } else if (delBtn) {
      deleteSelectedClip();
    }
  });

  // --- Transport, Aspect Ratio Quick Pills, Undo/Redo, Zoom ---
  document.querySelectorAll(".quick-ratio-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      pushHistory();
      project.aspect_ratio = btn.dataset.quickRatio;
      saveProject();
      renderInspector();
      syncPreviewAtPlayhead();
    });
  });

  if (projectNameInput) {
    projectNameInput.value = project.name || "Dự án Mới";
    projectNameInput.addEventListener("input", () => {
      project.name = projectNameInput.value;
      saveProject();
    });
  }

  btnDeselectClip.addEventListener("click", () => {
    selectedRef = null;
    renderTimeline();
    renderInspector();
  });

  btnPlayPause.addEventListener("click", () => (isPlaying ? stopPlayback() : startPlayback()));
  btnSeekStart.addEventListener("click", () => {
    stopPlayback();
    playhead = 0;
    updatePlayheadUI();
  });
  btnSeekEnd.addEventListener("click", () => {
    stopPlayback();
    playhead = getProjectTotalDuration();
    updatePlayheadUI();
  });
  btnStepBack?.addEventListener("click", () => {
    stopPlayback();
    playhead = Math.max(0, playhead - 1);
    updatePlayheadUI();
  });
  btnStepFwd?.addEventListener("click", () => {
    stopPlayback();
    playhead = Math.min(getProjectTotalDuration(), playhead + 1);
    updatePlayheadUI();
  });

  btnToggleMute?.addEventListener("click", () => {
    isMuted = !isMuted;
    if (muteIcon) {
      muteIcon.className = isMuted ? "fa-solid fa-volume-xmark text-xs text-rose-400" : "fa-solid fa-volume-high text-xs text-emerald-400";
    }
    syncPreviewAtPlayhead();
  });

  btnFullscreenPreview?.addEventListener("click", () => {
    if (!previewContainer) return;
    if (!document.fullscreenElement) previewContainer.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  });

  btnUndo?.addEventListener("click", undo);
  btnRedo?.addEventListener("click", redo);
  document.getElementById("btn-split-clip")?.addEventListener("click", splitClipAtPlayhead);
  document.getElementById("btn-duplicate-clip")?.addEventListener("click", duplicateSelectedClip);
  document.getElementById("btn-delete-clip")?.addEventListener("click", deleteSelectedClip);

  document.getElementById("btn-clear-timeline")?.addEventListener("click", () => {
    if (!confirm("Xóa toàn bộ các clip trên Timeline?")) return;
    stopPlayback();
    pushHistory();
    project.visual_clips = [];
    project.audio_clips = [];
    project.audio2_clips = [];
    project.text_clips = [];
    selectedRef = null;
    playhead = 0;
    saveProject();
    renderTimeline();
    renderInspector();
  });

  document.getElementById("btn-auto-fill")?.addEventListener("click", () => {
    stopPlayback();
    pushHistory();
    populateFromLibrary(project);
    selectedRef = null;
    playhead = 0;
    saveProject();
    autoFitZoom();
    renderTimeline();
    renderInspector();
    window.showToast(`Đã nạp ${project.audio_clips.length} bài hát & hình nền vào Timeline!`, "success");
  });

  document.getElementById("empty-btn-auto-fill")?.addEventListener("click", () => {
    document.getElementById("btn-auto-fill")?.click();
  });

  document.getElementById("empty-btn-upload")?.addEventListener("click", () => {
    activeBinTab = "upload";
    updateRailTabStyles();
    renderMediaBin();
  });

  timelineCanvas.addEventListener("click", (e) => {
    const jumpBtn = e.target.closest("[data-jump-bin]");
    if (!jumpBtn) return;
    activeBinTab = jumpBtn.dataset.jumpBin;
    updateRailTabStyles();
    renderMediaBin();
  });

  if (chkAutoFitVisual) {
    chkAutoFitVisual.checked = project.auto_fit_visual;
    chkAutoFitVisual.addEventListener("change", () => {
      pushHistory();
      project.auto_fit_visual = chkAutoFitVisual.checked;
      saveProject();
      renderTimeline();
    });
  }

  if (chkAutoFitAudio2) {
    chkAutoFitAudio2.checked = project.auto_fit_audio2 !== false;
    chkAutoFitAudio2.addEventListener("change", () => {
      pushHistory();
      project.auto_fit_audio2 = chkAutoFitAudio2.checked;
      saveProject();
      renderTimeline();
      syncPreviewAtPlayhead();
    });
  }

  let lastVisualTrackVol = (project.visual_track_volume ?? 0) > 0.001 ? project.visual_track_volume : 1.0;
  let lastAudioTrackVol = (project.audio_track_volume ?? 1.0) > 0.001 ? project.audio_track_volume : 1.0;
  let lastAudio2TrackVol = (project.audio2_track_volume ?? 1.0) > 0.001 ? project.audio2_track_volume : 1.0;

  function bindTrackVolumeControls(sliderEl, muteBtnEl, propKey, getLast, setLast) {
    if (sliderEl) {
      let sliderHistorySaved = false;
      sliderEl.addEventListener("pointerdown", () => {
        sliderHistorySaved = false;
      });
      sliderEl.addEventListener("input", () => {
        if (!sliderHistorySaved) {
          pushHistory();
          sliderHistorySaved = true;
        }
        const nextVal = Math.min(2, Math.max(0, Number(sliderEl.value) || 0));
        if (nextVal > 0.001) setLast(nextVal);
        project[propKey] = nextVal;
        saveProject();
        syncTrackVolumeUI();
        syncPreviewAtPlayhead();
      });
    }
    if (muteBtnEl) {
      muteBtnEl.addEventListener("click", () => {
        pushHistory();
        const cur = Number(project[propKey] ?? 0);
        if (cur > 0.001) {
          setLast(cur);
          project[propKey] = 0;
        } else {
          project[propKey] = getLast() > 0.001 ? getLast() : 1.0;
        }
        saveProject();
        syncTrackVolumeUI();
        syncPreviewAtPlayhead();
      });
    }
  }

  bindTrackVolumeControls(
    trackVolVisual,
    btnTrackMuteVisual,
    "visual_track_volume",
    () => lastVisualTrackVol,
    (v) => { lastVisualTrackVol = v; }
  );
  bindTrackVolumeControls(
    trackVolAudio,
    btnTrackMuteAudio,
    "audio_track_volume",
    () => lastAudioTrackVol,
    (v) => { lastAudioTrackVol = v; }
  );
  bindTrackVolumeControls(
    trackVolAudio2,
    btnTrackMuteAudio2,
    "audio2_track_volume",
    () => lastAudio2TrackVol,
    (v) => { lastAudio2TrackVol = v; }
  );

  const MIN_ZOOM_PX = 0.03;
  const MAX_ZOOM_PX = 60;

  function clampZoomPx(px) {
    return Math.min(MAX_ZOOM_PX, Math.max(MIN_ZOOM_PX, Number(px.toFixed(4))));
  }

  function pxFromSlider(val) {
    const t = Math.min(100, Math.max(0, Number(val) || 0)) / 100;
    return clampZoomPx(MIN_ZOOM_PX * Math.pow(MAX_ZOOM_PX / MIN_ZOOM_PX, t));
  }

  function sliderFromPx(px) {
    const clamped = clampZoomPx(px);
    const t = Math.log(clamped / MIN_ZOOM_PX) / Math.log(MAX_ZOOM_PX / MIN_ZOOM_PX);
    return Math.round(t * 100);
  }

  function syncZoomUI() {
    if (timelineZoom) timelineZoom.value = String(sliderFromPx(pxPerSec));
  }

  function autoFitZoom() {
    const dur = getProjectTotalDuration();
    if (dur > 0 && timelineScroll) {
      const avail = Math.max(240, (timelineScroll.clientWidth || 800) - 80);
      pxPerSec = clampZoomPx(Math.min(35, avail / dur));
      syncZoomUI();
    }
  }

  document.getElementById("btn-fit-zoom")?.addEventListener("click", () => {
    autoFitZoom();
    renderTimeline();
  });

  if (timelineZoom) {
    timelineZoom.addEventListener("input", () => {
      pxPerSec = pxFromSlider(timelineZoom.value);
      renderTimeline();
    });
  }
  document.getElementById("btn-zoom-in")?.addEventListener("click", () => {
    pxPerSec = clampZoomPx(pxPerSec * 1.25);
    syncZoomUI();
    renderTimeline();
  });
  document.getElementById("btn-zoom-out")?.addEventListener("click", () => {
    pxPerSec = clampZoomPx(pxPerSec / 1.25);
    syncZoomUI();
    renderTimeline();
  });

  if (timelineScroll) {
    timelineScroll.addEventListener(
      "wheel",
      (e) => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          const rect = timelineScroll.getBoundingClientRect();
          const cursorOffsetX = e.clientX - rect.left;
          const timeAtCursor = (timelineScroll.scrollLeft + cursorOffsetX) / pxPerSec;

          const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
          const nextPx = clampZoomPx(pxPerSec * factor);
          if (Math.abs(nextPx - pxPerSec) < 1e-6) return;

          pxPerSec = nextPx;
          syncZoomUI();
          renderTimeline();
          timelineScroll.scrollLeft = Math.max(0, timeAtCursor * pxPerSec - cursorOffsetX);
        } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          timelineScroll.scrollLeft += e.deltaY;
        }
      },
      { passive: false }
    );
  }

  // Keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    const tag = e.target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      undo();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
      e.preventDefault();
      redo();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
      e.preventDefault();
      duplicateSelectedClip();
    } else if (e.code === "Space") {
      e.preventDefault();
      isPlaying ? stopPlayback() : startPlayback();
    } else if (e.key === "b" || e.key === "B") {
      e.preventDefault();
      splitClipAtPlayhead();
    } else if (e.key === "Delete" || e.key === "Backspace") {
      if (selectedRef) {
        e.preventDefault();
        deleteSelectedClip();
      }
    }
  });

  // --- Chapters Modal ---
  const chaptersModal = document.getElementById("editor-chapters-modal");
  const chaptersTextarea = document.getElementById("editor-chapters-text");
  document.getElementById("btn-open-chapters")?.addEventListener("click", () => {
    if (chaptersTextarea) {
      chaptersTextarea.value = computeChaptersText() || "Chưa có clip âm thanh nào trên Track A1.";
    }
    chaptersModal?.classList.remove("hidden");
  });
  document.getElementById("btn-close-chapters")?.addEventListener("click", () => chaptersModal?.classList.add("hidden"));
  document.getElementById("btn-copy-editor-chapters")?.addEventListener("click", () => {
    window.copyTextToClipboard(chaptersTextarea?.value || "", "Đã sao chép YouTube Chapters!");
  });

  // --- Export Modal & SSE ---
  const exportModal = document.getElementById("editor-export-modal");
  const exportSummaryLine = document.getElementById("export-summary-line");
  const exportOutputFilename = document.getElementById("export-output-filename");
  const exportVideoMode = document.getElementById("export-video-mode");
  const exportVideoEncoder = document.getElementById("export-video-encoder");
  const exportEncoderHint = document.getElementById("export-encoder-hint");
  const btnStartExport = document.getElementById("btn-start-export");
  const btnCancelExport = document.getElementById("btn-cancel-export");

  let detectedEncoderInfo = null;

  async function refreshAvailableEncoders() {
    if (!exportVideoEncoder) return;
    try {
      const res = await fetch("/api/render/encoders");
      if (!res.ok) return;
      detectedEncoderInfo = await res.json();
      const available = new Set(detectedEncoderInfo.available || ["libx264"]);
      const labels = detectedEncoderInfo.labels || {};
      const preferredGpu = detectedEncoderInfo.preferred_gpu;

      Array.from(exportVideoEncoder.options).forEach((opt) => {
        if (opt.value === "auto") {
          opt.textContent = preferredGpu
            ? `Tự động (${labels[preferredGpu] || preferredGpu})`
            : "Tự động (Dùng CPU libx264)";
          return;
        }
        const ok = available.has(opt.value);
        opt.disabled = !ok;
        const baseLabel = opt.dataset.baseLabel || opt.textContent.replace(" (Không khả dụng)", "");
        opt.dataset.baseLabel = baseLabel;
        opt.textContent = ok ? baseLabel : `${baseLabel} (Không khả dụng)`;
      });

      if (exportEncoderHint) {
        if (preferredGpu) {
          exportEncoderHint.textContent = `Sẵn sàng: ${labels[preferredGpu] || preferredGpu}`;
          exportEncoderHint.className = "mt-1 text-[10px] text-emerald-400 truncate";
        } else {
          exportEncoderHint.textContent = "Chưa thấy GPU hỗ trợ — dùng CPU libx264";
          exportEncoderHint.className = "mt-1 text-[10px] text-slate-400 truncate";
        }
      }

      if (project.video_encoder && project.video_encoder !== "auto" && !available.has(project.video_encoder)) {
        project.video_encoder = "auto";
      }
      exportVideoEncoder.value = project.video_encoder || "auto";
    } catch {
      if (exportEncoderHint) exportEncoderHint.textContent = "Không kiểm tra được GPU, dùng mặc định";
    }
  }

  document.getElementById("btn-open-export")?.addEventListener("click", () => {
    if (exportSummaryLine) {
      const a2Count = (project.audio2_clips || []).length;
      const audLabel = a2Count > 0 ? `${project.audio_clips.length} Nhạc + ${a2Count} Âm thanh 2` : `${project.audio_clips.length} Âm thanh`;
      exportSummaryLine.textContent = `${project.visual_clips.length} Hình ảnh · ${audLabel} · ${project.text_clips.length} Chữ · ${project.aspect_ratio} · Tổng ${fmtTimecode(getProjectTotalDuration(), false)}`;
    }
    if (exportOutputFilename) exportOutputFilename.value = project.output_filename || "final_playlist_video.mp4";
    if (exportVideoMode) exportVideoMode.value = project.video_mode || "copy";
    if (exportVideoEncoder) exportVideoEncoder.value = project.video_encoder || "auto";
    if (!detectedEncoderInfo) refreshAvailableEncoders();
    exportModal?.classList.remove("hidden");
  });
  document.getElementById("btn-close-export")?.addEventListener("click", () => exportModal?.classList.add("hidden"));

  function updateExportUI(job) {
    const badge = document.getElementById("export-status-badge");
    const pctEl = document.getElementById("export-pct");
    const barEl = document.getElementById("export-progress-bar");
    const procEl = document.getElementById("export-processed");
    const spdEl = document.getElementById("export-speed");
    const etaEl = document.getElementById("export-eta");
    const elapEl = document.getElementById("export-elapsed");
    const logsEl = document.getElementById("export-logs");
    const dlBox = document.getElementById("export-completed-links");
    const dlVid = document.getElementById("export-dl-video");
    const dlChap = document.getElementById("export-dl-chapters");

    const map = { idle: "Sẵn sàng", running: "Đang Render...", completed: "Hoàn tất", failed: "Thất bại", cancelled: "Đã hủy" };
    if (badge) badge.textContent = map[job.status] || "Sẵn sàng";
    const pct = Number(job.progress_percent || 0).toFixed(1);
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (barEl) barEl.style.width = `${pct}%`;
    if (procEl) procEl.textContent = job.processed_hms || "00:00:00";
    if (spdEl) spdEl.textContent = `${job.speed_x || 0}x`;
    if (etaEl) etaEl.textContent = job.eta_display || "--";
    if (elapEl) elapEl.textContent = job.elapsed_display || "0s";
    if (logsEl && Array.isArray(job.logs)) {
      logsEl.textContent = job.logs.join("\n") || "Sẵn sàng xuất video...";
      logsEl.scrollTop = logsEl.scrollHeight;
    }

    const running = job.status === "running";
    if (btnStartExport) {
      btnStartExport.disabled = running;
      btnStartExport.classList.toggle("opacity-50", running);
    }
    if (btnCancelExport) btnCancelExport.classList.toggle("hidden", !running);

    if (dlBox) {
      if (job.status === "completed") {
        dlBox.classList.remove("hidden");
        if (dlVid) dlVid.href = `/api/render/outputs/download?file_id=${encodeURIComponent(job.output_filename)}`;
        if (dlChap) dlChap.href = `/api/render/outputs/download?file_id=${encodeURIComponent(job.chapters_filename)}`;
      } else {
        dlBox.classList.add("hidden");
      }
    }
  }

  function connectExportSSE() {
    if (activeEventSource) activeEventSource.close();
    activeEventSource = new EventSource("/api/render/events");
    activeEventSource.onmessage = (ev) => {
      try {
        const job = JSON.parse(ev.data);
        updateExportUI(job);
        if (job.status !== "running") {
          activeEventSource.close();
          activeEventSource = null;
          if (job.status === "completed") window.showToast("Xuất video hoàn tất!", "success");
          else if (job.status === "failed") window.showToast(job.error_message || "Render thất bại", "error");
        }
      } catch {
        // ignore parse errors
      }
    };
  }

  btnStartExport?.addEventListener("click", async () => {
    if (!project.visual_clips.length) {
      window.showToast("Cần ít nhất 1 video hoặc ảnh tĩnh trên Track Hình ảnh.", "warning");
      return;
    }
    project.output_filename = exportOutputFilename?.value?.trim() || "final_playlist_video.mp4";
    project.video_mode = exportVideoMode?.value || "copy";
    project.video_encoder = exportVideoEncoder?.value || "auto";
    saveProject();

    try {
      const res = await fetch("/api/render/timeline/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(project),
      });
      const data = await res.json();
      if (!res.ok) {
        window.showToast(data.detail || "Không thể bắt đầu xuất video.", "error");
        return;
      }
      updateExportUI(data);
      connectExportSSE();
      window.showToast("Đã bắt đầu xuất video từ Timeline!", "info");
    } catch {
      window.showToast("Lỗi kết nối khi bắt đầu xuất video.", "error");
    }
  });

  btnCancelExport?.addEventListener("click", async () => {
    const res = await fetch("/api/render/cancel", { method: "POST" });
    if (res.ok) updateExportUI(await res.json());
  });

  // --- Outputs Manager Modal ---
  const outputsModal = document.getElementById("editor-outputs-modal");
  const outputsListEl = document.getElementById("outputs-modal-list");
  const topOutputsCount = document.getElementById("top-outputs-count");
  const outputVideoModal = document.getElementById("editor-video-preview-modal");
  const outputVideoPlayer = document.getElementById("output-video-preview-player");
  const outputVideoTitle = document.getElementById("output-video-preview-title");

  async function refreshOutputsList() {
    if (!outputsListEl) return;
    try {
      const res = await fetch("/api/render/outputs");
      const items = res.ok ? await res.json() : [];
      if (topOutputsCount) topOutputsCount.textContent = String(items.length);
      if (!items.length) {
        outputsListEl.innerHTML = `<div class="p-8 text-center text-slate-400">Chưa có tệp kết quả nào trong <code class="text-slate-300">/output</code>.</div>`;
        return;
      }
      outputsListEl.innerHTML = items
        .map(
          (item) => `
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 hover:bg-slate-900/60">
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <i class="${item.file_type === "video" ? "fa-solid fa-film text-indigo-400" : "fa-regular fa-file-lines text-emerald-400"}"></i>
                <span class="font-medium text-white truncate">${escapeHtml(item.filename)}</span>
              </div>
              <p class="mt-0.5 font-mono text-[11px] text-slate-400">
                ${item.duration_hms ? `${item.duration_hms} · ` : ""}${item.size_display} · ${item.modified_at}
              </p>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              ${
                item.file_type === "video" && item.preview_url
                  ? `<button type="button" data-out-preview="${escapeHtml(item.preview_url)}" data-out-name="${escapeHtml(item.filename)}" class="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-slate-200 hover:bg-slate-700"><i class="fa-solid fa-play text-[10px]"></i> Xem</button>`
                  : `<button type="button" data-out-txt="${escapeHtml(item.relative_path)}" class="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-slate-200 hover:bg-slate-700"><i class="fa-regular fa-copy text-[10px]"></i> Xem &amp; Copy</button>`
              }
              <a href="${item.download_url}" class="inline-flex items-center gap-1 rounded-lg bg-cyan-500/90 px-2.5 py-1.5 font-semibold text-slate-950 hover:bg-cyan-400"><i class="fa-solid fa-download text-[10px]"></i> Tải</a>
              <button type="button" data-out-del="${escapeHtml(item.relative_path)}" data-out-name="${escapeHtml(item.filename)}" class="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-rose-300 hover:bg-rose-500/20"><i class="fa-regular fa-trash-can text-[10px]"></i></button>
            </div>
          </div>`
        )
        .join("");
    } catch {
      outputsListEl.innerHTML = `<div class="p-6 text-center text-rose-300">Không thể tải danh sách kết quả.</div>`;
    }
  }

  function openOutputsModal() {
    refreshOutputsList();
    outputsModal?.classList.remove("hidden");
  }

  document.getElementById("btn-open-outputs")?.addEventListener("click", openOutputsModal);
  document.getElementById("btn-export-open-outputs")?.addEventListener("click", () => {
    exportModal?.classList.add("hidden");
    openOutputsModal();
  });
  document.getElementById("btn-close-outputs")?.addEventListener("click", () => outputsModal?.classList.add("hidden"));
  document.getElementById("btn-close-output-video")?.addEventListener("click", () => {
    if (outputVideoPlayer) {
      outputVideoPlayer.pause();
      outputVideoPlayer.removeAttribute("src");
    }
    outputVideoModal?.classList.add("hidden");
  });

  outputsListEl?.addEventListener("click", async (e) => {
    const prevBtn = e.target.closest("[data-out-preview]");
    const txtBtn = e.target.closest("[data-out-txt]");
    const delBtn = e.target.closest("[data-out-del]");

    if (prevBtn && outputVideoPlayer) {
      if (outputVideoTitle) outputVideoTitle.textContent = prevBtn.dataset.outName || "Xem trước Video";
      outputVideoPlayer.src = prevBtn.dataset.outPreview;
      outputVideoModal?.classList.remove("hidden");
      outputVideoPlayer.play().catch(() => {});
    } else if (txtBtn) {
      const res = await fetch(`/api/render/outputs/text?file_id=${encodeURIComponent(txtBtn.dataset.outTxt)}`);
      if (res.ok) {
        if (chaptersTextarea) chaptersTextarea.value = await res.text();
        outputsModal?.classList.add("hidden");
        chaptersModal?.classList.remove("hidden");
      }
    } else if (delBtn) {
      if (!confirm(`Xóa "${delBtn.dataset.outName}"?`)) return;
      const res = await fetch(`/api/render/outputs?file_id=${encodeURIComponent(delBtn.dataset.outDel)}`, { method: "DELETE" });
      if (res.ok) {
        window.showToast("Đã xóa tệp kết quả.", "success");
        refreshOutputsList();
      }
    }
  });

  // Boot
  autoFitZoom();
  updateHistoryButtons();
  renderAll();
  if (initialJob && initialJob.status) {
    updateExportUI(initialJob);
    if (initialJob.status === "running") {
      connectExportSSE();
    }
  }
})();
