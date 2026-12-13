# Agy Thinking Delegation

Plugin Antigravity + Local MCP Server + Chrome Extension (Manifest V3) untuk mendelegasikan pertanyaan riset dan *second opinion* ke tab web **Gemini** (`gemini.google.com`) dan **DeepSeek** (`chat.deepseek.com`) yang sudah login dan di-pin di browser utamamu.

## Arsitektur

```
Antigravity (Agy)
  └── MCP stdio: thinking-delegation-bridge (mcp-server/)
        └── WebSocket lokal ws://127.0.0.1:47891
              └── Chrome Extension MV3 (extension/)
                    ├── Pinned Tab: gemini.google.com
                    └── Pinned Tab: chat.deepseek.com
```

- **Hemat token:** Agy hanya mengirim prompt dan menerima teks Markdown jawaban akhirnya saja (tanpa screenshot, tanpa HTML mentah, dan blok *thinking* DeepSeek otomatis disaring).
- **1 Tab Pinned per situs:** Ekstensi memakai ulang tab yang sudah di-pin sehingga sesi login tetap terjaga dan tidak membuka banyak tab baru.
- **Human-in-the-loop:** Jika sesi logout atau muncul CAPTCHA/verifikasi, ekstensi akan menghentikan permintaan dan memfokuskan tab tersebut agar kamu selesaikan manual.

## Struktur Direktori

- `mcp-server/` — Server MCP (TypeScript/Node.js) + WebSocket bridge lokal.
- `extension/` — Chrome Extension (Manifest V3) dengan adapter modular untuk Gemini & DeepSeek.
- `plugin/` — Sumber bundle Plugin Antigravity (`plugin.json`, `mcp_config.json`, `skills/thinking-delegation/SKILL.md`).

## Cara Memasang & Menguji

1. **Build MCP Server** (sudah dibuild otomatis):
   ```powershell
   cd mcp-server
   npm install
   npm run build
   ```
2. **Pasang Chrome Extension (Unpacked):**
   - Buka `chrome://extensions` di Chrome/Edge.
   - Aktifkan **Developer mode** (pojok kanan atas).
   - Klik **Load unpacked** dan pilih folder `extension/` dari proyek ini.
3. **Siapkan Pinned Tabs:**
   - Klik ikon ekstensi **Agy Thinking Delegation** di toolbar Chrome.
   - Pastikan statusnya **Connected** (jika Antigravity sudah memuat plugin).
   - Klik **Open & Pin** untuk **Gemini** dan **DeepSeek**, lalu pastikan kamu sudah login di kedua tab tersebut.
4. **Uji Cepat:**
   - Kamu bisa langsung tes lewat bagian **Quick Test** di popup ekstensi, atau langsung minta Agy di chat baru: *"Cek status web AI bridge lalu tanya DeepSeek pendapatnya tentang..."*.

## Menambah Provider Lain (mis. ChatGPT)

Cukup tambahkan adapter baru di `extension/content/adapters/<provider>.js`, daftarkan host-nya di `extension/manifest.json` dan `PROVIDERS` di `extension/background/service-worker.js`, lalu tambahkan enum provider di `mcp-server/src/index.ts`.
