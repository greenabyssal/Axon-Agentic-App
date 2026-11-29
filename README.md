# Axon — Local AI Agent Studio

Aplikasi AI agent lokal serba guna (berjalan di `http://127.0.0.1:3456`) dengan **BYO LLM Providers**, **Instruction Skills (`SKILL.md`)**, dan dua mode kerja terpadu:
- **Crypto Mode:** Pantau channel/grup **Telegram** real-time + metrik live **Dexscreener** + analisis AI.
- **Clipper Mode:** Auto-clip video **YouTube** atau **file video lokal** (`.mp4`, `.mov`, `.mkv`, `.webm`) menjadi klip pendek **9:16 Vertical (Shorts/Reels/TikTok)** atau **Original**, lengkap dengan burn-in subtitles, generator BGM (Gemini Lyria) + SFX prosedural lokal, preview player, dan download MP4.

## Cara Menjalankan (Windows 1-Klik)

1. Pastikan **Node.js 22+** sudah terpasang (`https://nodejs.org/`).
2. Double-click **`start.bat`** di folder root proyek — browser akan otomatis membuka `http://127.0.0.1:3456`.

### Mode Development
```bash
npm install
npm run dev
```

## Setup Cepat di Aplikasi

1. **Pasang BYO LLM API Key (`Settings -> LLM Providers`)**
   - Pilih preset (**OpenAI**, **OpenRouter**, **DeepSeek**, **Ollama Local**, **Anthropic**, atau **Gemini**) atau isi custom `Base URL` & `Model ID`.
   - API key dienkripsi AES-256-GCM di `data/secrets.enc.json` (tidak pernah dikirim mentah ke browser atau Git).
2. **Atur Skills (`Settings -> Skills (SKILL.md)`)**
   - Tersedia starter skills (`Memecoin Momentum`, `Rug Risk Checklist`, dan `YouTube Viral Clipper`).
   - Bisa toggle ON/OFF, paste/upload `.md`, import dari URL HTTPS raw, atau buat skill baru pakai **Create Skill with AI**.
3. **Mode Video Clipper (`Settings -> Media & STT`)**
   - Pastikan **`ffmpeg` & `ffprobe`** berstatus **Ready** (sudah terdeteksi otomatis jika ada di PATH).
   - Untuk download URL YouTube, install **`yt-dlp`** (misal `winget install yt-dlp`) atau isi path binary-nya di Settings.
   - Jika video lokal/YouTube tidak memiliki subtitle dan kamu tidak ingin paste transkrip manual, isi **Whisper / STT API** (OpenAI Whisper, Groq Whisper yang cepat, atau Faster-Whisper lokal).
4. **Mode Crypto (`Settings -> Telegram Monitor`)**
   - Ambil `API ID` dan `API Hash` dari `https://my.telegram.org`, login nomor + OTP (+ 2FA jika aktif), lalu centang channel/grup yang ingin dipantau — atau langsung paste CA / link Dexscreener di bar atas.
