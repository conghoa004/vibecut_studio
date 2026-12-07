# 🎬 VibeCut Studio — Web Video & Playlist Editor

Ứng dụng dựng video & ghép playlist trực tiếp trên trình duyệt theo kiến trúc **FastAPI MVC + TailwindCSS + Font Awesome + FFmpeg**, lấy cảm hứng từ giao diện CapCut.

---

## 🌟 Tính năng chính

- **Studio 1 màn hình duy nhất (`/`)**: Tất cả thao tác tải tệp, cắt ghép Timeline, xem trước, chỉnh hiệu ứng, xuất video và tải kết quả đều gói gọn trong một giao diện Studio liền mạch.
- **Timeline đa track (`Văn bản`, `Hình ảnh`, `Âm thanh`)**:
  - Ghép xen kẽ nhiều **Video** và **Ảnh tĩnh** với danh sách nhạc (tự động sắp xếp Natural Sort).
  - Kéo Playhead tua trực tiếp, **Cắt clip tại Playhead (`B`)**, **Trim In/Out**, chỉnh **tốc độ (`0.5x – 2.0x`)**, **âm lượng (`0% – 200%`)**, **Fade In/Out**.
  - Chỉnh **tỉ lệ khung hình** (`16:9`, `9:16`, `1:1`), **màu sắc (`Brightness`, `Contrast`, `Saturation`)** và **chèn chữ (`Text Overlay`)** xem trước trực tiếp.
  - Nút **Nạp nhanh Playlist**: Tự động đưa toàn bộ nhạc từ `/music` và tự lặp/giãn video hoặc ảnh nền khớp chính xác 100% thời lượng.
- **Tối ưu tốc độ Render**:
  - Tự động dùng **Stream Copy (`-c:v copy`)** siêu tốc khi Timeline không áp dụng cắt ghép/bộ lọc/chèn chữ phức tạp.
  - Dùng **FFmpeg NLE Filtergraph** khi có nhiều clip, cắt ghép, đổi tỉ lệ, chỉnh màu hoặc chèn chữ.
- **Upload có thanh tiến trình trực tiếp**: Kéo thả hoặc chọn nhiều file nhạc/video/ảnh ngay trong Studio với thanh `%`, dung lượng và tốc độ upload (`MB/s`).
- **Tự động tạo YouTube Chapters & Quản lý file đã xuất**: Xem trước, sao chép hoặc tải MP4 và file `_timestamps.txt` ngay trong Studio (`/output`).

---

## 📁 Cấu trúc thư mục

```text
MAKE_PLAYLIST/
├── app/
│   ├── __init__.py
│   ├── config.py                     # Cấu hình đường dẫn (/music, /video, /image, /output) & FFmpeg
│   ├── main.py                       # FastAPI entrypoint, mount static & routers
│   ├── models/                       # [M] Pydantic Models
│   │   ├── media_model.py            # AudioTrack, VideoAsset, ImageAsset, MediaLibraryState
│   │   ├── render_model.py           # RenderJob, RenderStatus, VideoMode, OutputFileItem
│   │   └── timeline_model.py         # TimelineProject, VisualClip, AudioClip, TextOverlayClip
│   ├── services/                     # Business Logic & FFmpeg Runner
│   │   ├── media_service.py          # Quét media, Natural Sort, upload chunked, xóa & probe metadata
│   │   └── render_service.py         # Biên dịch Timeline sang FFmpeg, SSE progress & outputs
│   ├── controllers/                  # [C] FastAPI Routers
│   │   ├── dashboard_controller.py   # GET / (VibeCut Studio)
│   │   ├── media_controller.py       # Media API: /api/media/*
│   │   └── render_controller.py      # Render & SSE API: /api/render/*
│   ├── views/                        # [V] Jinja2 View (TailwindCSS + Font Awesome)
│   │   └── editor.html               # Giao diện VibeCut Studio
│   └── static/
│       ├── css/custom.css
│       └── js/editor.js              # Engine Timeline, Preview, Inspector, Upload & Outputs Modal
├── music/                            # Thư mục lưu file nhạc đầu vào
├── video/                            # Thư mục lưu video loop nền
├── image/                            # Thư mục lưu ảnh tĩnh nền
├── output/                           # Thư mục lưu video MP4 & Chapters xuất ra
├── requirements.txt
├── run_web.py
└── README.md
```

---

## 💻 Cài đặt & Khởi chạy

```powershell
pip install -r requirements.txt
python run_web.py
```

Mở trình duyệt tại: **http://127.0.0.1:8008** (hoặc cổng được cấu hình trong `run_web.py`).
