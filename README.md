# PUN Cloud Server

Backend cloud untuk mengontrol aplikasi **AI Agent Coder**: akun user,
limit user free, proxy AI RanggaCode (API key hanya di server), dan panel
admin web + APK **PUN Cloud Admin**.

Node.js zero-dependency (tidak perlu `npm install`), database file JSON
dengan penulisan atomik di folder `DATA_DIR`.

> **Status:** paket ini siap deploy, tetapi **belum online publik** sampai
> kamu memilih hosting (Render/Railway/VPS) dan mengisi environment
> variable di sana. APK admin terhubung ke server lewat URL yang kamu isi
> di aplikasi.

## Fitur

- Auth user: register, login, profil + sisa kuota (`GET /api/me`).
  Password di-hash scrypt + salt, token login HMAC berumur terbatas.
- Limit user free global yang bisa diubah admin: `aiPerDay` (default 10),
  `storageMB` (default 100), `maxProjects` (default 5).
- `POST /api/ai`: wajib login user, cek blokir + kuota harian
  (reset harian Asia/Jakarta) sebelum memanggil RanggaCode dengan API key
  dari environment server. Pemakaian hanya naik bila upstream berhasil.
  User premium tanpa limit khusus = tanpa batas harian; admin bisa memberi
  `limitOverride` per user.
- Admin: login (rate limit percobaan), statistik, daftar/cari user, ubah
  limit free, ubah plan free/premium, limit khusus per user, ban/unban,
  reset pemakaian hari ini.
- Panel admin web Bahasa Indonesia di `GET /` (login, statistik, limit,
  daftar user) memakai API yang sama dengan APK admin.
- `GET /health` untuk tes koneksi dari APK.

## Environment variable

Lihat `.env.example`. Yang wajib diisi di hosting:

| Variable | Keterangan |
| --- | --- |
| `ADMIN_USERNAME` | Username admin, default `punnkocak`. |
| `ADMIN_PASSWORD` | **Wajib.** Password admin pilihanmu. Bila kosong, login admin dinonaktifkan. Tidak pernah disimpan di kode/disk; di-hash scrypt di memori saat server jalan. |
| `TOKEN_SECRET` | Secret acak panjang untuk token login (`openssl rand -hex 32`). Bila kosong, server membuat acak per proses dan token hangus tiap restart. |
| `RANGGACODE_API_KEY` | API key RanggaCode untuk proxy AI. Bila kosong, `/api/ai` membalas error konfigurasi. |
| `DATA_DIR` | Folder database JSON. Arahkan ke persistent disk/volume, mis. `/data`. |
| `PORT` | Port server (hosting biasanya mengisi otomatis). |
| `CORS_ORIGIN` | Origin yang diizinkan, default `*` (auth memakai Bearer token, tanpa cookie). |

Opsional untuk pengujian: `RANGGACODE_BASE_URL` mengganti endpoint
upstream AI, `TOKEN_TTL_SECONDS` mengubah umur token.

## Jalan lokal

Butuh Node.js 18+.

```bash
cd pun-cloud-server
ADMIN_PASSWORD='password-admin-kamu' \
TOKEN_SECRET='secret-acak-panjang' \
RANGGACODE_API_KEY='api-key-ranggacode-kamu' \
node server.js
```

Lalu buka `http://localhost:3000` untuk panel admin, atau
`http://localhost:3000/health` untuk cek server.

## Deploy

### Render

1. Buat **Web Service** dari repo/folder ini (runtime Node, atau Docker
   memakai `Dockerfile` yang tersedia).
2. Build command: kosong / `npm install` tidak diperlukan.
   Start command: `node server.js` (atau `npm start`).
3. Tambahkan **Persistent Disk** dan mount ke `/data`, lalu isi env
   `DATA_DIR=/data`.
4. Isi env `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `TOKEN_SECRET`,
   `RANGGACODE_API_KEY` di menu Environment.
5. Deploy, lalu catat URL publiknya, mis. `https://pun-cloud.onrender.com`.

Catatan: tanpa persistent disk, database JSON akan hilang saat deploy
ulang/restart di banyak hosting. Persistent disk di Render adalah fitur
berbayar pada sebagian plan; periksa plan kamu.

### Railway

1. Buat project dari folder/repo ini (Railway mendeteksi Node/Dockerfile).
2. Tambahkan **Volume** dan mount ke `/data`, isi `DATA_DIR=/data`.
3. Isi env yang sama seperti di atas di menu Variables.
4. Generate domain publik di Settings → Networking, catat URL-nya.

### VPS (Docker)

```bash
docker build -t pun-cloud-server .
docker run -d --name pun-cloud \
  -p 3000:3000 \
  -v pun-cloud-data:/data \
  -e ADMIN_USERNAME=punnkocak \
  -e ADMIN_PASSWORD='password-admin-kamu' \
  -e TOKEN_SECRET='secret-acak-panjang' \
  -e RANGGACODE_API_KEY='api-key-ranggacode-kamu' \
  pun-cloud-server
```

Untuk akses publik yang aman, pasang reverse proxy HTTPS di depan port
3000 (mis. Caddy atau Nginx + Let's Encrypt) dengan domain kamu, lalu
pakai URL `https://domain-kamu` di APK admin. Jangan expose panel admin
lewat HTTP publik tanpa HTTPS.

## Menghubungkan APK PUN Cloud Admin

1. Install `PUN-Cloud-Admin.apk`.
2. Isi **URL server** dengan URL publik hasil deploy
   (mis. `https://pun-cloud.onrender.com`), tekan **Tes Koneksi**.
3. Login dengan username admin dan password yang kamu isi sebagai
   `ADMIN_PASSWORD` di server. Password tidak ditanam di APK dan tidak
   disimpan aplikasi; yang disimpan hanya URL server dan token sesi.

## API ringkas

| Method | Endpoint | Auth | Keterangan |
| --- | --- | --- | --- |
| GET | `/health` | – | Status server |
| POST | `/api/auth/register` | – | Daftar user free |
| POST | `/api/auth/login` | – | Login user |
| GET | `/api/me` | User | Profil, plan, kuota hari ini |
| POST | `/api/ai` | User | Proxy AI + penegakan kuota, body `{ "prompt": "..." }` |
| POST | `/api/admin/login` | – | Login admin |
| GET | `/api/admin/stats` | Admin | Statistik + limit free |
| GET | `/api/admin/users?q=` | Admin | Daftar/cari user |
| PATCH | `/api/admin/settings/free-limit` | Admin | Ubah limit free |
| PATCH | `/api/admin/users/:id` | Admin | Ubah `plan`, `limitOverride`, `banned` |
| POST | `/api/admin/users/:id/reset-usage` | Admin | Reset pemakaian hari ini |

Semua respons JSON. Error berbentuk `{ "ok": false, "error": "..." }`
dengan pesan Bahasa Indonesia. Hash password, token secret, dan API key
tidak pernah dikembalikan API.

## Catatan penting soal limit

Limit free di server ini **baru benar-benar terpaksa** setelah aplikasi
AI Agent Coder untuk user diarahkan untuk:

1. login/register ke server ini, dan
2. memanggil AI lewat `POST /api/ai` server ini (API key RanggaCode
   pindah ke server),

bukan lagi memakai API key yang tertanam di APK user. Selama APK user
masih memanggil RanggaCode langsung dengan key tertanam, siapa pun yang
punya APK itu bisa memakai AI tanpa melewati limit server ini.
Integrasi AI Agent Coder APK ke cloud ini adalah langkah berikutnya.

Database JSON cocok untuk skala kecil/pribadi. Bila user sudah banyak,
migrasi ke SQLite/Postgres adalah langkah lanjutan yang masuk akal.
