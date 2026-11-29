# PLAN — voice, images, files

Status: **fase 1–4 dibangun** (fase 3 aktif lewat `MISTRAL_API_KEY`, diuji `scripts/smoke-stt.ts`). Semua klaim di bawah dicek langsung terhadap
`vibe-acp` 3.1.5 yang terpasang di mesin ini dan terhadap Bot API Telegram.

## 1. Apa yang Vibe benar-benar dukung (terverifikasi)

`initialize` → `agentCapabilities.promptCapabilities`:

```python
PromptCapabilities(audio=False, embedded_context=True, image=True)
```

Artinya:

| Kebutuhan | Didukung Vibe? | Konsekuensi untuk bot |
|---|---|---|
| Gambar sebagai bagian prompt | **ya** (`image=True`) | bot mengirim blok `image`; tidak perlu trik |
| Audio/voice sebagai prompt | **tidak** (`audio=False`) | STT **wajib di sisi bot**, hasilnya teks biasa |
| File teks sebagai konteks | **ya** (`embedded_context=True`) | blok `embedded_resource` |
| Rujukan file di workspace | **ya** | blok `resource_link` (hanya tautan, agent membaca sendiri) |

Bentuk blok yang diterima `session/prompt` (dari `vibe/acp/content.py`):

| `type` | Field | Catatan |
|---|---|---|
| `text` | `text` | dipakai sekarang |
| `image` | `mimeType`, `data` (base64) | mime hanya `image/png`, `image/jpeg`, `image/gif`, `image/webp`; **maks 10 MB/gambar, 8 gambar/pesan** |
| `resource_link` | `uri`, `name`, `title`, `description`, `mimeType`, `size` | tautan saja |
| `embedded_resource` | `resource` (`text` atau `blob` + `mimeType`) | isi ikut dikirim |

Blok lain → `InvalidRequestError: Unsupported ACP content block`.

Model default `mistral-large-4-0` punya `supports_images=True`, jadi jalur gambar
seharusnya jalan — tetap perlu satu probe nyata (lihat §6).

## 2. Kondisi mesin (terverifikasi)

- `ffmpeg` ada di `/usr/bin/ffmpeg` → konversi `oga/opus` Telegram ke `wav 16 kHz mono` siap.
- Mesin STT: **belum ada** (`whisper`, `whisper-cli`, `faster_whisper`, `vosk` semuanya tidak ada).
- `MISTRAL_API_KEY` tidak ditemukan di `~/.vibe/.env` → opsi STT cloud butuh key baru.
- aarch64, 8 core, RAM 7.7 GB → whisper `base`/`small` int8 realistis untuk voice pendek.

## 3. Batas Telegram yang menentukan desain

| Batas | Nilai | Dampak |
|---|---|---|
| Bot mengunduh file (`getFile`) | 20 MB | video/audio besar harus ditolak dengan sopan |
| Bot mengunggah dokumen | 50 MB | `/send` di atas itu ditolak |
| Voice note | OGG/Opus, umumnya < 1 MB | aman |
| Foto | Telegram mengirim beberapa ukuran | ambil yang terbesar |

## 4. Desain per fase

### Fase 1 — gambar masuk (paling kecil, membuktikan pipeline)

Pesan berisi `photo` atau `document` dengan mime `image/*`:

1. Ambil ukuran terbesar (`photo.at(-1)`), atau `document.file_id` untuk gambar tak terkompresi.
2. `getFile` → unduh ke memori → validasi mime ada di daftar Vibe dan ukuran ≤ 10 MB.
3. Susun prompt: blok `text` (caption user, atau placeholder `[gambar]`) + blok `image`.
4. Sisa alur sama seperti teks: `prompt(content)`.

Perubahan kode: `TgUpdate['message']` diperluas (`photo`, `document`, `caption`), `Telegram.getFile`+`download`,
`Acp.prompt` menerima array blok (bukan hanya `text`), `VibeSession.prompt` menerima konten.

### Fase 2 — file masuk (user → agent)

1. `getFile` → simpan ke `PROJECT_INBOX` (default `<project>/.telegram/inbox/`) dengan nama
   `<timestamp>-<nama-asli-disanitasi>`; tolak > 20 MB sebelum unduh.
2. Tentukan cara menyampaikannya ke agent:
   - teks & ≤ ~128 KB (`text/*`, `.md`, `.json`, `.csv`, `.py`, …) → blok `embedded_resource` berisi teks,
     sehingga agent tidak perlu membuka apa pun;
   - selain itu → blok `resource_link` + satu baris `text` berisi path relatif, supaya agent tahu file ada
     di workspace dan bisa membukanya dengan tool-nya sendiri.
3. Balas satu pesan konfirmasi: nama, ukuran, path, dan bagaimana ia dikirim (embedded/link).

Catatan: bot ini menolak method ACP `fs/read_text_file`; karena itu `embedded_resource` dipilih untuk
file kecil (tidak memicu `fs/*`), sedangkan file besar diserahkan ke tool milik Vibe.

### Fase 3 — voice → teks (STT via Voxtral)

Keputusan: **Mistral Voxtral REST**, bukan model lokal. Yang dipakai sudah ada di SDK
`mistralai` yang ikut terpasang, jadi tidak perlu dependency baru (`fetch` + `FormData` cukup).

1. `voice` (OGG/Opus) atau `audio` (m4a/mp3) → `getFile` (≤ 20 MB) → unduh ke temp.
2. `ffmpeg -i in -ar 16000 -ac 1 out.wav` → format & level konsisten sebelum dikirim.
3. `POST https://api.mistral.ai/v1/audio/transcriptions`, multipart:

   | Field | Nilai |
   |---|---|
   | `model` | `voxtral-mini-latest` (default, bisa ditimpa `STT_MODEL`) |
   | `file` | wav hasil konversi |
   | `language` | opsional, `STT_LANGUAGE` (mis. `id`) |

   Header `Authorization: Bearer $MISTRAL_API_KEY`.
4. Ambil `text` dari respons → kirim `🎙 <transkrip>` ke chat → jalankan sebagai prompt teks biasa
   (`STT_AUTO_PROMPT=0` → hanya menampilkan transkrip, tidak dijalankan).
5. Tanpa `MISTRAL_API_KEY`, fitur ini **nonaktif** dengan pesan jelas, bukan error misterius.

Catatan biaya: Voxtral ditagih per menit audio; `STT_MAX_SEC` (default 300) adalah remnya, dan
transkrip tidak disimpan ke disk.

### Fase 4 — file keluar (agent → user)

Dua jalur, keduanya di dalam `PROJECTS_ROOT` saja:

**A. `/send <path>`** — path relatif terhadap `cwd` project; di luar root ditolak (aturan sama
dengan `/cd`). Kirim dengan `sendDocument` (multipart, batas 50 MB) atau `sendPhoto` untuk gambar.

**B. Auto-send artefak** — event ACP sudah membawa path file yang disentuh tool:

```
tool_call_update.locations = [{ path: "/…/out/report.md", line: 12 }, …]
kind    ∈ read | edit | delete | move | search | execute | think | fetch | switch_mode | other
status  = completed
```

Aturan pengiriman otomatis:

1. Kumpulkan `path` dari update dengan `kind ∈ {edit, move}` dan `status = completed`
   (file yang benar-benar dibuat/diubah, bukan yang dibaca).
2. Saring: harus di dalam `PROJECTS_ROOT`, bukan direktori yang diabaikan
   (`.git/`, `node_modules/`, `.telegram/`, `*.lock`), ukuran ≤ `AUTO_SEND_MAX_MB` (default 20).
3. Kirim maksimal `AUTO_SEND_MAX` file per giliran (default 3), sekali per path per giliran
   (dedupe), setelah giliran selesai — bukan di tengah streaming.
4. Caption: `📎 <path relatif> · <ukuran>`; gambar dikirim sebagai foto.
5. `AUTO_SEND=0` mematikan perilaku ini per chat (`/autosend off`), karena refactor besar bisa
   menghasilkan puluhan file.

## 5. Keputusan yang sudah diambil

| # | Keputusan | Pilihan |
|---|---|---|
| 1 | Engine STT | **Mistral Voxtral REST** (`/v1/audio/transcriptions`), butuh `MISTRAL_API_KEY` |
| 2 | Lokasi file masuk | **`<project>/.telegram/inbox/`** (tersembunyi, otomatis ditambahkan ke `.gitignore` project) |
| 3 | File keluar | **`/send <path>` + auto-send artefak** (`AUTO_SEND`, default aktif, dibatasi 3 file/20 MB per giliran) |

Blocker: `MISTRAL_API_KEY` belum ada di `.env`. Sampai diisi, fase 3 nonaktif dan fase 1/2/4 tetap jalan.

## 6. Verifikasi per fase (tanpa biaya model kalau bisa)

| Fase | Cara uji |
|---|---|
| 1 | Prompt bergambar ke sesi nyata; pastikan `session/prompt` diterima dan model menyebut isi gambar. Uji juga gambar 11 MB (harus ditolak rapi) |
| 2 | Kirim file kecil & 25 MB ke bot; cek path di `.telegram/inbox/`, cek `.gitignore` project ter-update, cek file besar ditolak sebelum diunduh |
| 3 | `ffmpeg` + `curl -F model=voxtral-mini-latest -F file=@sample.wav` dengan key; lalu voice note nyata lewat bot, bandingkan transkrip |
| 4 | `/send` file 1 KB (ok), 60 MB (ditolak), `../../etc/passwd` (ditolak); satu giliran yang mengedit 2 file memicu tepat 2 kiriman, dan refactor besar tetap dibatasi |

## 7. Konfigurasi baru

```
PROJECT_INBOX=.telegram/inbox   # relatif ke project; otomatis masuk .gitignore project
MAX_DOWNLOAD_MB=20
MAX_UPLOAD_MB=50

# STT (Voxtral REST)
MISTRAL_API_KEY=                # wajib untuk fase 3
STT_MODEL=voxtral-mini-latest
STT_LANGUAGE=                   # opsional, mis. id
STT_MAX_SEC=300
STT_AUTO_PROMPT=1

# file keluar
SEND_MAX_MB=50
AUTO_SEND=1
AUTO_SEND_MAX=3
AUTO_SEND_MAX_MB=20
```

## 8. Di luar cakupan

- TTS / balasan suara.
- Video sebagai konteks visual (masuk sebagai file biasa, bukan frame).
- OCR khusus: gambar diserahkan ke model vision Vibe.
- Upload ke luar mesin (S3 dsb).
