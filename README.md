# AgentApp v1 — Local Crypto Alpha Analyzer

Aplikasi AI agent lokal (berjalan di `http://127.0.0.1:3456`) untuk memantau channel/grup **Telegram** secara real-time, mengambil metrik live dari **Dexscreener**, dan menganalisis token memakai **LLM API pilihanmu sendiri (BYO Model)** + **Instruction Skills (`SKILL.md`)**.

## Cara Menjalankan (Windows 1-Klik)

1. Pastikan **Node.js 22+** sudah terpasang (`https://nodejs.org/`).
2. Double-click **`start.bat`** di folder root proyek.
   - Saat pertama kali dijalankan, `start.bat` akan otomatis `npm install`, build aplikasi, dan membuka browser ke `http://127.0.0.1:3456`.

### Mode Development
```bash
npm install
npm run dev
```
- Backend Fastify + WebSocket: `http://127.0.0.1:3456`
- Frontend Vite dev server: `http://localhost:5173`

## Setup Cepat di Aplikasi

1. **Pasang BYO LLM API Key (`Settings -> LLM Providers`)**
   - Pilih preset (**OpenAI**, **OpenRouter**, **DeepSeek**, **Ollama Local**, **Anthropic**, atau **Gemini**) atau isi custom `Base URL` & `Model ID`.
   - Masukkan API key (disimpan terenkripsi AES-256-GCM di `data/secrets.enc.json` — tidak pernah dikirim balik dalam bentuk mentah ke browser atau Git).
   - Klik **Test** lalu **Save Profile**.
2. **Atur Skills (`Settings -> Skills (SKILL.md)`)**
   - Sudah tersedia 2 starter skill (`Memecoin Momentum` dan `Rug Risk Checklist`).
   - Bisa toggle ON/OFF, paste/upload `.md`, import dari raw HTTPS URL, atau pakai **Create Skill with AI**.
   - Semua skill bersifat *instruction-only* (teks panduan analisis, tanpa eksekusi kode eksternal).
3. **Konek Telegram Real-Time (`Settings -> Telegram Monitor`)**
   - Ambil `API ID` dan `API Hash` dari `https://my.telegram.org`.
   - Masukkan nomor HP, lalu input kode OTP (dan password 2FA jika aktif).
   - Centang channel/grup alpha yang ingin dipantau lalu klik **Save Watchlist**.
4. **Tes Tanpa Telegram**
   - Paste Contract Address (EVM/Solana) atau link Dexscreener di kolom atas lalu klik **Scan**.
