# AGENTS.md

## Backend dan database

- **Backend:** Express + TypeScript di `backend/`, di-build ke CommonJS dan di-deploy lewat Coolify sebagai **KaffePOS API** (`https://api.kaffepos.my.id`, di balik Cloudflare).
- **Database:** PostgreSQL biasa lewat `DATABASE_URL` (`backend/src/core/db.ts`). Production memakai Postgres di Coolify (**kaffepos-db**, satu jaringan Docker dengan backend, jadi `DB_SSL=false`). InsForge tidak dipakai lagi: layanannya ditutup pada Desember 2026.
- **Perubahan skema:** tambahkan file SQL baru di `backend/migrations/`; jangan ubah migrasi yang sudah diterapkan (runner memeriksa checksum). Database kosong menyiapkan dirinya sendiri dari `backend/bootstrap/` (salinan `database/*.sql`, dijaga identik oleh `backend/src/core/bootstrapSql.test.ts`).
- **IP pengunjung:** pakai `getClientIp(req)` dari `backend/src/lib/clientIp.ts`, jangan `req.ip` atau `X-Forwarded-For` (keduanya berisi alamat Cloudflare atau bisa dipalsukan).
- **Kunci:** env backend ada di Coolify; salinan lokal di `backend/.env*.local` diabaikan git. Jangan pernah commit kunci.

## Pekerjaan UI dan teks

Untuk setiap perubahan tampilan, ikon, atau teks yang terlihat pengguna:

1. Baca `DESIGN.md` untuk arah desain (identitas, warna, tipografi, ikon, penamaan).
2. Pakai skill `antislop`, `antislop-ui`, dan `antislop-copywriting` sebagai saringan, lalu jalankan Delivery Gate sebelum menyerahkan hasil. Pasang dengan `npx skills add miqdadbadjuber/anti-slop`.
3. Jangan pakai `ui-ux-pro-max` atau `taste-skill` untuk layar kasir: default geraknya bertentangan dengan dial MOTION 1.
