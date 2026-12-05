# Hướng dẫn sử dụng

## 🛠️ Cài đặt

1. **Cài đặt Userscript:** Cài đặt tệp `userscript-playground-executor-en.user.js` vào trình duyệt của bạn (thông qua Tampermonkey hoặc công cụ quản lý userscript tương tự).
2. **Cài đặt thư viện:** Chạy tệp `INSTALL.bat` (lệnh này sẽ tự động chạy `npm install`).
3. **Khởi chạy máy chủ:** Chạy tệp `START.bat`.
   - `API_KEYS` mặc định: `my-secret-key`
   - *(Tùy chọn)* Bạn có thể mở và chỉnh sửa giá trị này trực tiếp bên trong tệp `START.bat`.
4. **Kết nối Google AI Studio:**
   - Truy cập [Google AI Studio](https://aistudio.google.com/).
   - Nhập `API_KEYS` của bạn và nhấn **Connect**.
   - Cấp quyền cho trình duyệt (Lỗi Network):
   - Nếu gặp lỗi `Network`, hãy cấp quyền truy cập mạng nội bộ (Local Network Access) hoặc quyền truy cập thiết bị trên trình duyệt khi được yêu cầu.
   - Tham khảo hình ảnh `network.jpg` bên dưới để biết cách cấp quyền.

   ![Fix for Network Error - Enable device access permission in browser](network.jpg)

5. **Cấu hình trên SillyTavern:**
   - **Custom Endpoint (Base URL):** `http://0.0.0.0:8787/v1` (hoặc `http://localhost:8787/v1`)
   - **Custom API Key:** `my-secret-key` *(hoặc key bạn đã đổi ở Bước 3)*

---

## 🧠 Thinking level

Có thể chọn mức độ suy nghĩ theo một trong các cách sau:

- **Thêm hậu tố vào model ID:** `-minimal`, `-low`, `-medium`, `-high`, `-xhigh`.
  - Ví dụ: `gemini-4-hydrogen-high`, `gemini-3.8-flash-minimal`, `gemini-4-carbon-medium`.
- **Gửi field trong request** (OpenAI-compatible):
  - `reasoning_effort`: `minimal` / `low` / `medium` / `high` / `xhigh` / `max` (hoặc `none` để tắt).
  - `thinking_level`: giống các giá trị trên.
  - `thinking_budget`: số token suy nghĩ (dùng cho model không hỗ trợ level).
  - `extra_body.google.thinking_config`: ví dụ `{ "thinking_level": "high", "thinking_budget": 16000 }`.

Mức hỗ trợ mặc định:

| Model | Thinking level |
| --- | --- |
| `gemini-4-hydrogen`, `gemini-4-neon` | `minimal`, `low`, `medium`, `high`, `xhigh` |
| `gemini-4-carbon` | `low`, `medium`, `high` |
| `gemini-3.x`, `gemini-4-argon` | `minimal`, `low`, `medium`, `high` |
| `gemma-*` | Không có level; level gửi lên được quy đổi thành `thinking_budget` (`minimal`=1, `low`=1024, `medium`=16000, `high`/`xhigh`=32000) |

`GET /v1/models` liệt kê cả model gốc lẫn tất cả biến thể thinking level được hỗ trợ (ví dụ `gemini-4-hydrogen-low`, `gemini-4-hydrogen-high`), kèm field `thinking_levels`.

Phần suy nghĩ của model được trả về trong `reasoning_content` (mặc định) hoặc trong thẻ `<think>...</think>` nếu đặt `THINK_TAGS=1`.

Biến môi trường tùy chọn:

- `THINKING_LEVEL`: mức mặc định khi client không gửi.
- `THINKING_MAP`: ghi đè mã level, ví dụ `{"low":1,"medium":2,"high":3,"minimal":4,"xhigh":6}`.
- `SUPPORTED_THINKING_LEVELS`: giới hạn level theo model, ví dụ `{"gemini-4-hydrogen":["low","medium","high"]}`.
- `THINKING_CONFIG_INDEX`: vị trí `thinkingConfig` trong `generationConfig`, mặc định `16`.
- `MODELS_EXPAND_THINKING=0`: không tự thêm các biến thể thinking level vào `/v1/models`.
- `MODELS`: danh sách model gốc, ví dụ `MODELS=gemini-4-hydrogen,gemini-3.8-flash`.

## ⚠ Lưu ý

- **Sử dụng Preset:** Nếu dùng Preset, quá trình suy nghĩ (*Thinking*) sẽ hoạt động dựa theo **Chuỗi tư duy (Chain of Thought)** được thiết lập sẵn trong Preset đó.