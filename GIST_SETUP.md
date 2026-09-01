# ☁️ Panduan Setup GitHub Gist Sync

Fitur ini menyimpan `data.json` (daftar grup, notif, stats) dan `settings.json`
(keywords) ke GitHub Gist — sehingga **setiap redeploy ke akun Railway baru**,
data langsung dilanjutkan dari cloud tanpa reset.

---

## Langkah 1 — Buat GitHub Gist

1. Buka **https://gist.github.com** (login GitHub kamu)
2. Klik **"+"** atau **"New gist"**
3. Isi:
   - **Gist description**: `zippy-wabot data`
   - **Filename**: `data.json`
   - **Content**: `{}`
4. Klik **"Create secret gist"** (secret = private, tidak muncul di Google)
5. Setelah dibuat, lihat URL-nya:
   ```
   https://gist.github.com/usernamu/abc123def456abc123def456abc123de
                                     ↑ ini GIST_ID kamu (32 karakter)
   ```
6. Copy **GIST_ID** tersebut

---

## Langkah 2 — Buat GitHub Personal Access Token

1. Buka **https://github.com/settings/tokens** (Personal access tokens → Classic)
2. Klik **"Generate new token (classic)"**
3. Isi:
   - **Note**: `zippy-wabot gist sync`
   - **Expiration**: No expiration (atau 1 year)
   - **Scopes**: centang ✅ **`gist`** (hanya ini yang dibutuhkan)
4. Klik **"Generate token"**
5. **Copy token** yang muncul (mulai `ghp_...`) — hanya tampil sekali!

---

## Langkah 3 — Set Environment Variables di Railway

Di Railway dashboard project kamu → **Variables** tab → tambahkan:

| Variable Name | Value |
|---|---|
| `GIST_ID` | `abc123def456...` (32 karakter dari URL Gist) |
| `GIST_TOKEN` | `ghp_xxxxxxxxxxxx` (token dari GitHub) |

---

## Langkah 4 — Push data awal ke Gist (pertama kali)

Setelah bot berjalan dengan env variable sudah di-set, ketik di grup **Notif BOT**:

```
.sync
```

Bot akan langsung push semua data saat ini (19 grup, keywords, stats) ke Gist.
Cek hasilnya dengan:

```
.gist
```

---

## Cara Kerja Setelah Setup

```
Bot start baru (Railway akun baru)
  → Baca GIST_ID & GIST_TOKEN dari env
  → Fetch data.json + settings.json dari Gist
  → Lanjut dengan data lengkap (grup, keywords, stats) ✅

Bot berjalan normal
  → Setiap ada perubahan (.add, .kw add, dll)
  → saveData() dipanggil
  → Gist sync dijadwalkan (debounce 30 detik)
  → Data otomatis tersimpan ke cloud

Ganti akun Railway bulan depan
  → Deploy project baru
  → Set GIST_ID & GIST_TOKEN yang SAMA
  → Bot start → ambil data dari Gist → lanjut! ✅
```

---

## Perintah Baru (dari grup Notif BOT)

| Perintah | Fungsi |
|---|---|
| `.gist` | Lihat status Gist sync (aktif/tidak, waktu sync terakhir, jumlah data) |
| `.sync` | Force push data ke Gist sekarang (tidak perlu tunggu 30 detik) |
| `.ping` | Sekarang juga tampil info status Gist |

---

## Troubleshooting

| Masalah | Solusi |
|---|---|
| Bot bilang "Gist tidak aktif" | Pastikan GIST_ID dan GIST_TOKEN sudah di-set di Railway |
| Sync gagal HTTP 401 | Token salah atau expired → buat token baru |
| Sync gagal HTTP 404 | GIST_ID salah → cek URL Gist kamu |
| Data tidak update setelah restart | Ketik `.sync` dulu sebelum mematikan bot lama |

---

## Tips

- **Sebelum ganti akun Railway**: Ketik `.sync` dulu di grup untuk pastikan
  data terbaru sudah tersimpan ke Gist
- **GIST_TOKEN sama** dipakai terus meskipun ganti akun Railway — token ini
  milik akun GitHub kamu yang tetap
- Gist menyimpan **history versi** — kalau ada data corrupt, bisa restore
  dari versi sebelumnya di gist.github.com
