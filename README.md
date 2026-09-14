# 🤖 Zippy Store — WhatsApp Notif Bot

Bot pemantau keyword. Login pakai **nomor BISNIS** (scan QR). Kalau di grup yang
dipantau ada keyword (mis. "wtb netflix"), bot kirim notif ke grup **Notif BOT**.
Semua perintah dijalankan dari **nomor PRIBADI** di dalam grup itu.

---

## 1. Persiapan (sekali aja)

1. Pastikan **Node.js v20+** sudah terinstall. Cek: `node --version`
2. Buka folder ini di terminal, jalankan:
   ```
   npm install
   ```
3. Edit file **settings.json**:
   - `ownerNumber` → isi **nomor PRIBADI** kamu, format `628xxxxxxxxx` (pakai 62, tanpa + atau 0).
   - `keywords` → daftar kata yang mau dideteksi (sudah ada contoh, bebas diubah).

## 2. Bikin grup WhatsApp

- Buat grup baru, namai **Notif BOT**.
- Anggotanya: **nomor bisnis** + **nomor pribadi** kamu. (cukup 2 itu)

## 3. Jalankan bot

```
npm start
```

- Muncul **QR code** di terminal → scan pakai **WA BISNIS**
  (WhatsApp > Perangkat Tertaut > Tautkan Perangkat).
- Kalau muncul "✅ BOT TERHUBUNG" berarti sukses.

## 4. Setup awal (dari nomor PRIBADI, di grup Notif BOT)

```
.sethere                         → set grup ini sebagai pusat notif
.groups                          → lihat daftar semua grup + nomor index-nya
.add 3 thr GRUP THRONE           → pantau grup index 3, kode .thr, nama "GRUP THRONE"
```

Ulangi `.add` untuk tiap grup yang mau dipantau (kasih prefix beda: thr, jkt, dll).

## 5. Pemakaian harian

| Perintah | Fungsi |
|---|---|
| (otomatis) | Bot kirim notif tiap ada keyword |
| `thr0001 done` | Tandai notif sudah kamu respon |
| `.reply thr0001 <pesan>` | Balas DM langsung ke pengirim lead |
| `.list` | Lihat semua notif yang belum direspon |
| `.monitored` | Lihat grup yang dipantau |
| `.kw` | Lihat daftar keyword |
| `.kw add wtb disney` | Tambah keyword |
| `.kw del wtb disney` | Hapus keyword |
| `.help` | Daftar semua perintah lengkap |

---

## 6. Broadcast Rutin Promosi ke Grup (`.rtn`)

Fitur untuk promosi terjadwal setiap hari ke beberapa grup toko yang dipilih secara otomatis:

| Perintah | Fungsi | Contoh |
|---|---|---|
| `.rtn grup` | Lihat daftar grup target promosi | `.rtn grup` |
| `.rtn addgrup <index/jid>` | Tambahkan grup ke target promosi | `.rtn addgrup 1, 3, 5` |
| `.rtn delgrup <index/jid>` | Hapus grup dari target promosi | `.rtn delgrup 2` |
| `.rtn cleargrup` | Kosongkan semua grup target | `.rtn cleargrup` |
| `.rtn jeda <min> <max>` | Atur jeda antar pengiriman grup (detik) | `.rtn jeda 20 40` (atau `.rtn jeda 30 30`) |
| `.rtn list` | Lihat semua jadwal routine harian | `.rtn list` |
| `.rtn add <HH:MM> <pesan>` | Buat jadwal harian baru (mendukung spin `{a\|b}`) | `.rtn add 12:00 {Siang kak\|Halo}! Promo...` |
| `.rtn addimg <HH:MM> <url> <pesan>` | Buat jadwal harian + URL gambar | `.rtn addimg 23:00 https://i.imgur.com/x.jpg Tutup toko` |
| (Kirim Foto + caption `.rtn add ...`) | Buat jadwal harian + foto yang dikirim | Kirim foto + caption `.rtn add 12:00 Promo siang` |
| `.rtn toggle <id>` | On/Off routine tertentu tanpa hapus | `.rtn toggle rtn1` |
| `.rtn test <id>` | Tes kirim routine tersebut sekarang | `.rtn test rtn1` |
| `.rtn del <id>` | Hapus routine harian | `.rtn del rtn1` |
| `.rtn stop` | Hentikan broadcast routine berjalan | `.rtn stop` |

---

## ⚠️ Catatan penting

- **Bot harus terus jalan** selama mau memantau.
- **Backup Cloud (GitHub Gist)**: Semua pengaturan grup target, routine harian, keyword, dan notif otomatis tersimpan di Gist jika `GIST_ID` & `GIST_TOKEN` di-set. Aman saat ganti akun Railway tiap bulan!
- Kalau perlu ganti nomor bot: hapus folder `sesi_baru`, jalankan ulang, scan QR baru.
- File `data.json` & folder `sesi_baru` jangan dihapus (isinya sesi login & data bot).

