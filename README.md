# Agy Thinking Delegation

**Agy Thinking Delegation** (`v0.4.2`) adalah paket lengkap **Antigravity Plugin + Local MCP Server + Chrome Extension (Manifest V3)** untuk mendelegasikan riset, brainstorming, *second opinion*, hingga pembacaan dan pengeditan file (*zero-token-pass-through*) ke tab web **Gemini** (`gemini.google.com`) dan **DeepSeek** (`chat.deepseek.com`) yang sudah login dan di-pin di browser utamamu.

Dengan arsitektur ini, Antigravity berperan sebagai **orkestrator hemat token**: prompt dan konteks file besar diproses langsung oleh Web AI di browser, sementara Antigravity hanya menerima jawaban Markdown akhir atau ringkasan diff yang ringkas.

---

## Fitur Utama

- **4 Unified MCP Tools**: Seluruh kapabilitas diringkas ke 4 tool utama (`web_ai_status`, `web_ai_chats`, `ask_web_ai`, `web_ai_job`) agar mudah ditemukan dan selalu aktif di Antigravity.
- **Hemat Token (Zero-Token-Pass-Through)**:
  - Hanya teks Markdown jawaban akhir yang dikembalikan (tanpa screenshot, tanpa HTML mentah, dan blok *thinking* DeepSeek disaring otomatis).
  - Fitur `file_paths` dan `edit_files` membaca serta menulis file langsung antara disk lokal dan Web AI melalui MCP server tanpa membanjiri context window Antigravity.
- **Single, Parallel & Cross-Critique**: Kirim prompt ke satu provider, bandingkan Gemini & DeepSeek secara paralel, atau jalankan *cross-critique* 2 tahap (`drafter` -> `critic`) di sisi MCP server sehingga hanya hasil tinjauan akhir yang kembali.
- **Gemini Task Mode (PM / Konsultan / Researcher)**: Mendukung mode **Task** dan **Chat** pada Gemini (`gemini_mode: "preserve" | "task" | "chat"`), mempertahankan sesi `/task` saat membuat tugas baru, mendeteksi indikator progres Task mode, jendela stabilitas lebih panjang (`4500ms`) untuk alur multi-langkah, serta deteksi aman checkpoint konfirmasi (*Take control* / *Ambil alih* / *Approve* / *Confirm* → `needs_user_action`).
- **Auto-Push Tanpa Timer & Polling (`job_event`)**: Content script memantau penyelesaian respons dengan `MutationObserver` dan langsung mendorong hasil ke MCP server lewat WebSocket (`web_ai_job(action="wait")` & `ask_web_ai` pada Gemini), sehingga AGY tidak perlu membuat timer atau loop polling dan tidak terkena timeout callback MV3 >30 detik.
- **Default Gemini `Neon` + Penalaran Tertinggi (`Tingkat penalaran: Tinggi`)**: Secara default meminta `gemini_model: "neon"` dan `gemini_reasoning: "highest"` (termasuk ekspansi accordion *Tingkat penalaran* / *Reasoning level* pada UI `?hl=id`), dengan pelaporan `modelStatus` yang jujur.
- **Workspace Directory → Task Mode Otomatis**: Saat `workspace_root` diberikan bersama `new_chat: true` (`auto_task_for_workspace: true`), otomatis memilih mode **Task** dan menyisipkan header `[Local Workspace Directory on this machine: <path>]` (saat `new_chat: false`, header tetap disertakan tanpa memaksa klik toggle tersembunyi). Status `folderLink` dilaporkan jujur karena sandbox browser tidak dapat auto-mount folder macOS tanpa pemilihan manual di UI.
- **Project-Scoped Gemini Notebooks**: Otomatis mengelompokkan percakapan Gemini Chat mode ke dalam Notebook sesuai nama proyek (`project_name` / `workspace_root`).
- **Dedicated `thinking-delegator` Agent & Routing Rule**: Bundel plugin menyertakan `agents/thinking-delegator.md` dan `rules/AGENTS.md` agar Antigravity dapat mendelegasikan peran PM, konsultan, dan researcher dengan mudah (serta membangunkan parent agent otomatis saat memakai `invoke_subagent`).
- **Async Long-Running Jobs**: Mendukung tugas berdurasi panjang (mis. Gemini Deep Research atau DeepThink) dengan mekanisme `start` -> `poll` -> `cancel`.
- **Safe File Editing & Rollback**: Setiap edit file oleh Web AI divalidasi secara atomik, dibatasi ke `workspace_root` (file rahasia diblokir), dibackup otomatis ke `.agy-backups/<backupId>/`, dan dapat di-rollback kapan saja.
- **1 Tab Pinned per Provider & Human-in-the-Loop**: Menggunakan ulang tab yang di-pin agar sesi login terjaga. Jika terjadi logout atau CAPTCHA/verifikasi, ekstensi akan berhenti dengan aman dan memfokuskan tab untuk diselesaikan manual oleh pengguna.
- **Telemetri Sesi**: Melacak jumlah permintaan, tingkat keberhasilan, latensi, dan estimasi token orkestrator yang berhasil dihemat.

---

## Arsitektur

```text
Antigravity (Agy)
  └── MCP stdio: thinking-delegation-bridge (mcp-server/)
        ├── File Broker (sandboxed disk I/O + .agy-backups/)
        ├── Metrics Tracker (latency & offloaded token telemetry)
        └── WebSocket lokal: ws://127.0.0.1:47891
              └── Chrome Extension MV3 (extension/)
                    ├── Pinned Tab: https://gemini.google.com
                    └── Pinned Tab: https://chat.deepseek.com
```

---

## Struktur Direktori

```text
agy-thinking-delegation/
├── extension/                  # Chrome Extension (Manifest V3)
│   ├── manifest.json
│   ├── background/             # WebSocket client & tab orchestration
│   ├── content/                # Shared DOM helpers & modular adapters (gemini.js, deepseek.js)
│   └── popup/                  # UI status koneksi, Open & Pin, dan Quick Test
├── mcp-server/                 # Local MCP Server + WebSocket bridge (TypeScript/Node.js)
│   ├── src/
│   │   ├── index.ts            # Definisi 4 MCP tools & handler
│   │   ├── bridge.ts           # WebSocket server & request lifecycle
│   │   ├── file-broker.ts      # Sandboxed file reader, SEARCH/REPLACE editor & rollback
│   │   └── metrics.ts          # Telemetri sesi & estimasi token
│   └── test/                   # Unit tests (node --test)
└── plugin/                     # Bundle Plugin Antigravity
    ├── plugin.json
    ├── mcp_config.json         # Konfigurasi MCP server untuk Antigravity
    ├── agents/
    │   └── thinking-delegator.md # Agent khusus delegasi PM/konsultan/researcher
    ├── rules/
    │   └── AGENTS.md           # Rule routing otomatis always-on
    └── skills/
        └── thinking-delegation/
            └── SKILL.md        # Panduan skill untuk Antigravity
```

---

## Prasyarat

- **Node.js** versi `20+` dan `npm`
- **Google Chrome** (atau browser berbasis Chromium seperti Edge/Brave)
- Akun aktif yang sudah login di [Gemini](https://gemini.google.com) dan/atau [DeepSeek](https://chat.deepseek.com)
- **Google Antigravity** (IDE/CLI)

---

## Instruksi Instalasi

### 1. Clone Repository

```bash
git clone https://github.com/ahmedamedfz/agy-thinking-delegation.git
cd agy-thinking-delegation
```

### 2. Build & Test MCP Server

```powershell
cd mcp-server
npm install
npm run build
npm test
```

Pastikan semua unit test lulus (`pass`) dan folder `mcp-server/dist/` berhasil terbentuk.

### 3. Pasang Plugin ke Antigravity

Salin isi folder `plugin/` ke direktori plugin lokal Antigravity:

- **Windows (PowerShell):**
  ```powershell
  $pluginDir = "$env:USERPROFILE\.gemini\config\plugins\thinking-delegation"
  New-Item -ItemType Directory -Force -Path $pluginDir | Out-Null
  Copy-Item -Recurse -Force .\plugin\* $pluginDir
  ```
- **macOS / Linux:**
  ```bash
  mkdir -p ~/.gemini/config/plugins/thinking-delegation
  cp -r ./plugin/* ~/.gemini/config/plugins/thinking-delegation/
  ```

Setelah disalin, buka file `mcp_config.json` di dalam folder plugin tersebut (`~/.gemini/config/plugins/thinking-delegation/mcp_config.json`) dan sesuaikan path absolut menuju `mcp-server/dist/index.js` di komputermu:

```json
{
  "mcpServers": {
    "thinking-delegation-bridge": {
      "command": "node",
      "args": [
        "/PATH/KE/agy-thinking-delegation/mcp-server/dist/index.js"
      ],
      "env": {
        "BRIDGE_PORT": "47891"
      }
    }
  }
}
```

> **Catatan Windows:** Gunakan forward slash (`/`) atau double backslash (`\\`) pada path JSON, misalnya `C:/Users/nama/agy-thinking-delegation/mcp-server/dist/index.js`.

Setelah itu, **restart atau reload Antigravity** (dan pastikan plugin **Thinking Delegation (Web AI Bridge)** aktif di Plugins Manager).

### 4. Pasang Chrome Extension (Load Unpacked)

1. Buka `chrome://extensions` di Chrome/Edge.
2. Aktifkan **Developer mode** di pojok kanan atas.
3. Klik **Load unpacked** lalu pilih folder `extension/` dari repository ini.
4. Pin ikon **Agy Thinking Delegation** ke toolbar browser agar mudah dipantau.

### 5. Siapkan Pinned Tabs & Login

1. Klik ikon ekstensi **Agy Thinking Delegation** di toolbar Chrome.
2. Pastikan indikator status menunjukkan **Connected** (menandakan ekstensi sudah tersambung ke MCP server yang dijalankan Antigravity).
3. Klik **Open & Pin** untuk **Gemini** dan **DeepSeek**.
4. Login secara manual ke akun Gemini dan DeepSeek di kedua tab tersebut jika belum login.

---

## Cara Penggunaan

### Pengujian Cepat via Popup Ekstensi

Di popup ekstensi Chrome, kamu bisa langsung menggunakan bagian **Quick Test** untuk memastikan pengiriman prompt dan pengambilan jawaban dari tab Gemini maupun DeepSeek berjalan normal.

### Contoh Penggunaan di Chat Antigravity

Setelah plugin dan ekstensi terhubung, kamu cukup memberi instruksi natural di Antigravity:

1. **Cek Status Bridge & Kesiapan Tab**
   > *"Cek status web AI bridge dan pastikan tab Gemini serta DeepSeek siap dipakai."*

2. **Tanya Satu Provider (Second Opinion / Riset)**
   > *"Tanya DeepSeek pendapatnya tentang arsitektur state management berikut..."*

3. **Perbandingan Paralel (Gemini vs DeepSeek)**
   > *"Bandingkan pendapat Gemini dan DeepSeek secara paralel mengenai tradeoff PostgreSQL vs SQLite untuk aplikasi lokal."*

4. **Cross-Critique (Draft + Review Otomatis)**
   > *"Gunakan cross-critique: minta DeepSeek membuat rancangan skema API, lalu minta Gemini mengkritisi dan menyempurnakannya."*

5. **Analisis & Edit File Tanpa Membebani Token Antigravity**
   > *"Delegasikan ke Gemini untuk membaca `src/app.ts` dan tambahkan validasi input menggunakan zero-token file editing (dry run dulu)."*

6. **Rollback Perubahan File**
   > *"Rollback edit terakhir dengan backup ID `<backup_id>`."*

7. **Tugas Riset Panjang (Async Job)**
   > *"Aktifkan mode Deep Research di Gemini lalu jalankan async job untuk meriset perbandingan library WebSocket Node.js."*

---

## Referensi 4 MCP Tools

| Tool | Fungsi Utama | Aksi / Mode Penting |
| :--- | :--- | :--- |
| **`web_ai_status`** | Cek koneksi WebSocket, kontrol tab browser, dan metrik telemetri | `action`: `"status"`, `"control"` (`focus`, `ensure`, `stop`, `reset`, `set_mode`, `health`), `"metrics"` (`summary`, `recent`, `reset`) |
| **`web_ai_chats`** | Kelola percakapan, Gemini Notebooks, dan pemulihan jawaban | `action`: `"new_chat"` (dengan `project_name`), `"list"`, `"switch"`, `"history"`, `"last_response"` (`markdown`, `code`, `json`, `meta`) |
| **`ask_web_ai`** | Kirim prompt sinkron (auto-push pada Gemini) dengan dukungan lampiran file | `mode`: `"single"`, `"parallel"`, `"cross_critique"`; opsi `gemini_mode` (`preserve` / `task` / `chat`), `gemini_model` (default `"neon"`), `gemini_reasoning` (default `"highest"`), `auto_task_for_workspace` (default `true`), `new_chat` (`false` untuk lanjut thread PM/konsultan), `file_paths`, `attach_mode` (`inline` / `upload`), `extract_format` |
| **`web_ai_job`** | Jalankan tugas asinkron panjang (event-driven push) & edit file langsung ke disk | `action`: `"start"` (mendukung `gemini_mode`, `gemini_model`, `gemini_reasoning`, `auto_task_for_workspace`), `"wait"` (blocking push tanpa timer/polling), `"poll"`, `"cancel"`, `"edit_files"` (`dry_run`, `allow_create`), `"rollback_edit"` |

### Mode UI yang Didukung (`set_mode`)
- **DeepSeek:** `deepthink`, `web_search`
- **Gemini:** `task`, `chat`, `thinking`, `deep_research`, `fast`

---

## Keamanan & Batasan

- **Workspace Sandbox:** Pembacaan (`file_paths`) dan pengeditan (`edit_files`) dibatasi hanya pada file di dalam `workspace_root`.
- **Blokir File Rahasia:** File sensitif seperti `.env`, private key, dan file kredensial otomatis diblokir agar tidak pernah terkirim ke Web AI.
- **Backup Otomatis:** Setiap perubahan via `edit_files` menyimpan salinan file asli di `.agy-backups/<backupId>/` (sudah masuk `.gitignore`).
- **Tanpa Bypass CAPTCHA/Login:** Jika sesi berakhir atau muncul verifikasi manusia, tool mengembalikan status `needs_user_action` dan meminta pengguna menyelesaikannya secara manual di browser.

---

## Troubleshooting

- **Status ekstensi `Disconnected`:**
  - Pastikan Antigravity sedang terbuka dan plugin `thinking-delegation` sudah aktif.
  - Pastikan `npm run build` sudah dijalankan di `mcp-server/` sehingga `mcp-server/dist/index.js` tersedia.
  - Periksa path absolut di `~/.gemini/config/plugins/thinking-delegation/mcp_config.json`.
- **Port `47891` bentrok:**
  - Ubah `BRIDGE_PORT` di `mcp_config.json` dan sesuaikan port WebSocket pada ekstensi jika diperlukan.
- **Request timeout padahal Web AI masih mengetik:**
  - Jangan langsung mengirim ulang prompt. Minta Antigravity memulihkan jawaban terakhir via `web_ai_chats` dengan `action: "last_response"`.
- **Adapter tidak menemukan input/tombol setelah update UI Gemini/DeepSeek:**
  - Refresh tab Gemini/DeepSeek, atau reload ekstensi di `chrome://extensions`.

---

## Catatan Gemini Desktop (`Gemini.app`)

Pada macOS, `/Applications/Gemini.app` (`com.google.GeminiMacOS`) adalah aplikasi native Swift/AppKit (bukan Chrome/Electron WebView) tanpa API/CLI publik untuk komunikasi dua arah otomatis. Oleh karena itu, otomasi penuh (auto-send, auto-model, auto-push balik ke AGY, dan zero-token file broker) tetap menggunakan **Chrome Extension Bridge** ke tab `gemini.google.com`.

---

## Changelog

### v0.4.2
- **Gemini Task Mode & Agent Bundle**: Menambahkan dukungan mode `task`/`chat`, `detectTaskCheckpoint()` (*Take control* / approval → `needs_user_action`), jendela stabilitas `4500ms` untuk tugas multi-langkah, `plugin/agents/thinking-delegator.md`, dan `plugin/rules/AGENTS.md`.
- **Event-Driven Auto-Push (`job_event`)**: Watcher `MutationObserver` di content script mendorong hasil selesai/checkpoint langsung ke MCP server via WebSocket (`ask_web_ai` dan `web_ai_job(action="wait")`), tanpa timer/polling manual.
- **Default Gemini `Neon` + Reasoning Tertinggi**: `ensureModelAndReasoning()` menarget tombol header **`Gemini Neon`** dan memperluas accordion **`Tingkat penalaran`** untuk memilih **`Tinggi` (*Sangat menyeluruh*)**, dengan pelaporan `modelStatus` yang jujur.
- **Workspace Directory → Task Mode**: `auto_task_for_workspace: true` mengaktifkan mode `task` saat `new_chat: true` dan menyisipkan header path direktori lokal tanpa memaksa klik toggle tersembunyi ketika `new_chat: false`.
- **Perbaikan Submit UI `?hl=id`**: `fillInput()` menyertakan `beforeinput` + fallback `<p>` Quill dan memverifikasi hasil submit secara jujur beserta detail `debug`.

---

## Menambah Provider Lain (mis. ChatGPT / Claude)

Arsitektur ekstensi bersifat modular. Untuk menambah provider baru:
1. Buat adapter DOM baru di `extension/content/adapters/<provider>.js`.
2. Daftarkan `host_permissions` dan `content_scripts` di `extension/manifest.json`.
3. Tambahkan konfigurasi provider di `PROVIDERS` pada `extension/background/service-worker.js`.
4. Tambahkan enum provider baru di `mcp-server/src/index.ts`.
