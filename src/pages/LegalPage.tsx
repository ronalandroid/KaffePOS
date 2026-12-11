import { ArrowLeft, ExternalLink, FileText, Shield } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import {
  SUPPORT_EMAIL,
  SUPPORT_EMAIL_URL,
  SUPPORT_INSTAGRAM_URL,
  SUPPORT_WHATSAPP_URL,
} from '../lib/support';

type LegalKind = 'terms' | 'privacy';

interface LegalSection {
  title: string;
  paragraphs: string[];
}

interface LegalDocument {
  eyebrow: string;
  title: string;
  summary: string;
  sections: LegalSection[];
}

const LAST_UPDATED = '11 Desember 2026';

/**
 * Legal identity of the business that runs KaffePOS.
 * OWNER MUST FILL: the repo has no registered business name, address or NIB/registration
 * number, so these stay empty until the owner provides them. Do not guess them. While a field
 * is empty the pages show the support email instead of that detail.
 */
const LEGAL_OPERATOR = {
  name: '',
  address: '',
  registrationNumber: '',
};

function operatorParagraphs(): string[] {
  const lines: string[] = [];
  if (LEGAL_OPERATOR.name) lines.push(`Layanan KaffePOS dikelola oleh ${LEGAL_OPERATOR.name}.`);
  if (LEGAL_OPERATOR.address) lines.push(`Alamat: ${LEGAL_OPERATOR.address}.`);
  if (LEGAL_OPERATOR.registrationNumber) lines.push(`Nomor Induk Berusaha (NIB): ${LEGAL_OPERATOR.registrationNumber}.`);
  lines.push(`Untuk urusan hukum, tagihan, dan privasi, hubungi ${SUPPORT_EMAIL}.`);
  return lines;
}

const LEGAL_CONTENT: Record<LegalKind, LegalDocument> = {
  terms: {
    eyebrow: 'Ketentuan Penggunaan',
    title: 'Ketentuan Penggunaan KaffePOS',
    summary: 'Dokumen ini mengatur penggunaan layanan KaffePOS untuk operasional kasir, backoffice, sinkronisasi data, dan layanan pendukung yang kami sediakan.',
    sections: [
      {
        title: '1. Cakupan layanan',
        paragraphs: [
          'KaffePOS menyediakan aplikasi point of sale, manajemen menu, laporan, sinkronisasi data, dan integrasi printer thermal untuk membantu operasional bisnis pengguna.',
          'Sebagian fitur dapat berubah mengikuti paket berlangganan, pembaruan produk, atau kebutuhan keamanan sistem tanpa menghilangkan fungsi inti yang sudah aktif untuk pelanggan.',
        ],
      },
      {
        title: '2. Tanggung jawab pengguna',
        paragraphs: [
          'Pengguna wajib menjaga kerahasiaan akun, kode OTP, perangkat kasir, serta memastikan data operasional yang dimasukkan ke sistem akurat dan sah digunakan.',
          'Pengguna tidak diperkenankan memakai KaffePOS untuk aktivitas yang melanggar hukum, menyalahgunakan akses akun lain, mengganggu layanan, atau mencoba mengambil data di luar hak aksesnya.',
        ],
      },
      {
        title: '3. Langganan dan pembayaran',
        paragraphs: [
          'Paket Kopi Susu dan Signature dibayar di muka untuk satu periode: 30, 90, 180, atau 365 hari. Pembayaran diproses oleh Mayar lewat QRIS atau virtual account bank. Paket aktif setelah Mayar mengonfirmasi pembayaran kamu.',
          'Masa aktif dihitung sejak pembayaran dikonfirmasi. Kalau kamu memperpanjang paket yang sama sebelum masa aktifnya habis, periode baru dimulai setelah periode lama selesai, jadi sisa hari kamu tidak hilang.',
          'Saat ini, kalau kamu pindah ke paket lain saat paket lama masih aktif, paket lama langsung berhenti dan sisa masa aktifnya tidak dipindahkan ke paket baru.',
        ],
      },
      {
        title: '4. Perpanjangan dan berhenti berlangganan',
        paragraphs: [
          'Akun baru mendapat trial 14 hari dengan akses fitur Signature. Saat trial selesai, akun kembali ke paket Secangkir gratis. Tidak ada paket berbayar yang aktif sendiri dan tidak ada tagihan yang dibuat.',
          'KaffePOS tidak menarik pembayaran secara otomatis. Kami tidak menyimpan data kartu atau rekening kamu, jadi tidak ada uang yang terpotong sendiri di akhir periode trial maupun periode berbayar.',
          'Untuk memperpanjang, kamu membayar lagi dari menu Pengaturan, bagian Billing dan Langganan. Kalau masa aktif paket berbayar habis dan kamu belum membayar lagi, akun kembali ke paket Secangkir.',
          'Untuk berhenti berlangganan, cukup jangan bayar periode berikutnya. Paket tetap aktif sampai akhir periode yang sudah kamu bayar.',
        ],
      },
      {
        title: '5. Pengembalian dana',
        paragraphs: [
          // OWNER MUST DECIDE: the refund rules (including unused days) are not set yet. Do not
          // state a refund or no-refund rule here until the owner decides it.
          'Aturan pengembalian dana belum ditetapkan. Sampai aturannya dimuat di halaman ini, setiap permintaan pengembalian dana kami tinjau satu per satu.',
          `Kalau kamu terkena tagihan ganda, atau sudah membayar tapi paket tidak aktif, kirim bukti pembayaran ke ${SUPPORT_EMAIL}. Kami cek transaksinya di Mayar, lalu mengaktifkan paket kamu atau membahas pengembalian dananya lewat email.`,
        ],
      },
      {
        title: '6. Ketersediaan layanan',
        paragraphs: [
          'Kami berupaya menjaga layanan tetap tersedia, namun pemeliharaan terjadwal, gangguan jaringan, kegagalan pihak ketiga, atau kondisi force majeure dapat menyebabkan layanan tidak sepenuhnya tersedia sementara waktu.',
          'Pengguna disarankan tetap menyiapkan prosedur operasional cadangan yang wajar untuk kondisi offline, kendala printer, atau gangguan perangkat.',
        ],
      },
      {
        title: '7. Pembatasan tanggung jawab',
        paragraphs: [
          'KaffePOS tidak bertanggung jawab atas kehilangan keuntungan, kerugian tidak langsung, atau dampak lanjutan yang timbul dari penggunaan layanan di luar panduan operasional yang wajar.',
          'Tanggung jawab kami dibatasi pada upaya perbaikan layanan, investigasi insiden, dan dukungan yang proporsional sesuai paket dan kanal support yang berlaku.',
        ],
      },
      {
        title: '8. Pengakhiran dan bantuan',
        paragraphs: [
          'Pengguna dapat berhenti menggunakan layanan kapan saja. Kami dapat menangguhkan atau mengakhiri akses akun bila ditemukan pelanggaran keamanan, penyalahgunaan sistem, atau kewajiban komersial yang tidak dipenuhi.',
          'Untuk klarifikasi, komplain, atau kebutuhan bantuan operasional, pengguna dapat menghubungi kanal support resmi KaffePOS yang tercantum pada halaman ini.',
        ],
      },
      {
        title: '9. Hukum yang berlaku',
        paragraphs: [
          'Ketentuan ini tunduk pada hukum Republik Indonesia.',
          'Kalau ada perselisihan, kita coba selesaikan dulu lewat kanal support. Kalau tidak selesai, perselisihan diselesaikan menurut hukum yang berlaku di Indonesia.',
        ],
      },
      {
        title: '10. Pengelola layanan',
        paragraphs: operatorParagraphs(),
      },
    ],
  },
  privacy: {
    eyebrow: 'Kebijakan Privasi',
    title: 'Kebijakan Privasi KaffePOS',
    summary: 'Dokumen ini menjelaskan data yang diproses KaffePOS, tujuan penggunaannya, serta langkah perlindungan yang kami terapkan untuk layanan web KaffePOS.',
    sections: [
      {
        title: '1. Data yang diproses',
        paragraphs: [
          'Kami dapat memproses data akun seperti nama, email, profil usaha, data transaksi, inventaris, aktivitas login, log notifikasi, serta metadata teknis yang diperlukan untuk menjaga layanan tetap berjalan.',
          'Beberapa data operasional juga dapat tersimpan lokal di perangkat secara offline untuk menjaga kelangsungan penggunaan saat koneksi tidak stabil, lalu disinkronkan kembali ketika koneksi tersedia.',
        ],
      },
      {
        title: '2. Tujuan penggunaan data',
        paragraphs: [
          'Data diproses untuk autentikasi, sinkronisasi operasional toko, pengiriman OTP atau notifikasi transaksi, analitik operasional dasar, pemulihan akun, dan peningkatan reliabilitas layanan.',
          'Kami tidak menjual data pribadi pengguna ke pihak ketiga untuk tujuan iklan pihak ketiga.',
        ],
      },
      {
        title: '3. Perlindungan data',
        paragraphs: [
          'Kami menggunakan kontrol akses berbasis akun, pembatasan service role pada backend, enkripsi jalur komunikasi, serta pencatatan insiden operasional untuk membantu mendeteksi penyalahgunaan dan gangguan layanan.',
          'Meski demikian, tidak ada sistem yang sepenuhnya bebas risiko. Pengguna tetap perlu menjaga keamanan perangkat, email, dan kredensial akunnya sendiri.',
        ],
      },
      {
        title: '4. Penyedia pihak ketiga',
        paragraphs: [
          'Mayar memproses pembayaran langganan. Data yang dikirim: nama, email, nominal, dan paket yang kamu beli.',
          'Resend mengirim email akun, misalnya kode OTP, tautan atur ulang kata sandi, dan bukti pembayaran. Data yang dikirim: alamat email dan isi email tersebut.',
          'Sentry mencatat error di aplikasi web dan server supaya kami bisa memperbaikinya. Data yang dikirim: pesan error, halaman atau alamat API yang sedang dibuka, serta jenis browser dan perangkat.',
          'Cloudflare berada di depan situs dan API KaffePOS sebagai CDN dan perlindungan dari serangan. Semua permintaan ke KaffePOS, termasuk alamat IP kamu, melewati Cloudflare.',
          'Server aplikasi dan database berjalan di VPS sewaan dari Contabo dan dikelola dengan Coolify.',
          'Firebase Crashlytics hanya dipakai di aplikasi Android. Aplikasi Android belum tersedia, jadi saat ini tidak ada data yang dikirim ke Crashlytics.',
          'Sebagian penyedia di atas memproses data di server di luar Indonesia. Pemrosesan oleh mereka juga mengikuti kebijakan privasi masing-masing.',
        ],
      },
      {
        title: '5. Retensi data dan hak pengguna',
        paragraphs: [
          'Data disimpan selama diperlukan untuk operasional layanan, kepatuhan, penyelesaian sengketa, audit keamanan, dan dukungan pelanggan sesuai kebutuhan bisnis yang wajar.',
          'Pengguna dapat meminta pembaruan data akun, klarifikasi penggunaan data, atau bantuan penutupan akun melalui kanal support resmi KaffePOS.',
          `Kamu bisa meminta salinan data akun, perbaikan data yang salah, penghapusan akun, atau menarik persetujuan pemrosesan data dengan mengirim email ke ${SUPPORT_EMAIL}.`,
        ],
      },
      {
        title: '6. Kontak privasi dan support',
        paragraphs: [
          'Jika ada pertanyaan mengenai privasi, insiden akun, atau permintaan bantuan terkait data, silakan hubungi KaffePOS melalui email atau WhatsApp resmi yang tercantum di bawah.',
        ],
      },
      {
        title: '7. Pengelola layanan',
        paragraphs: operatorParagraphs(),
      },
    ],
  },
};

const CONTACT_LINKS = [
  {
    label: 'Email Support',
    href: SUPPORT_EMAIL_URL,
    value: SUPPORT_EMAIL,
  },
  {
    label: 'WhatsApp Support',
    href: SUPPORT_WHATSAPP_URL,
    value: 'Chat Admin KaffePOS',
  },
  {
    label: 'Instagram KaffePOS',
    href: SUPPORT_INSTAGRAM_URL,
    value: '@kaffepos',
  },
];

export default function LegalPage({ kind }: { kind: LegalKind }) {
  const navigate = useNavigate();
  const legalDocument = LEGAL_CONTENT[kind];

  return (
    <div className="min-h-[100dvh] bg-slate-950 text-slate-100">
      <div className="mx-auto flex min-h-[100dvh] w-full max-w-5xl flex-col px-5 py-6 sm:px-8 sm:py-10">
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm font-semibold text-slate-200 transition hover:border-slate-700 hover:bg-slate-800"
          >
            <ArrowLeft size={16} />
            Kembali
          </button>
          <div className="inline-flex items-center gap-2 rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-xs font-semibold uppercase tracking-wide text-emerald-300">
            {kind === 'terms' ? <FileText size={16} /> : <Shield size={16} />}
            Terakhir diperbarui {LAST_UPDATED}
          </div>
        </div>

        <div className="mt-8 max-w-3xl">
          <p className="text-sm font-semibold tracking-[0.24em] text-amber-400">
            {legalDocument.eyebrow}
          </p>
          <h1 className="mt-3 text-3xl font-black text-white sm:text-4xl">
            {legalDocument.title}
          </h1>
          <p className="mt-4 text-sm leading-7 text-slate-300 sm:text-base">
            {legalDocument.summary}
          </p>
        </div>

        <div className="mt-8 grid gap-4 lg:grid-cols-[minmax(0,1fr)_280px] lg:items-start">
          <div className="space-y-4">
            {legalDocument.sections.map((section) => (
              <section
                key={section.title}
                className="rounded-lg border border-slate-800 bg-slate-900/70 p-5 sm:p-6"
              >
                <h2 className="text-lg font-bold text-white">
                  {section.title}
                </h2>
                <div className="mt-3 space-y-3 text-sm leading-7 text-slate-300">
                  {section.paragraphs.map((paragraph, index) => (
                    <p key={`${section.title}-${index}`}>{paragraph}</p>
                  ))}
                </div>
              </section>
            ))}
          </div>

          <aside className="rounded-lg border border-slate-800 bg-slate-900/70 p-5 sm:p-6">
            <p className="text-sm font-bold text-white">Kontak resmi KaffePOS</p>
            <p className="mt-2 text-sm leading-6 text-slate-300">
              Hubungi kanal resmi berikut untuk bantuan operasional, isu akun, atau pertanyaan privasi.
            </p>
            <div className="mt-5 space-y-3">
              {CONTACT_LINKS.map((link) => (
                <a
                  key={link.label}
                  href={link.href}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-start justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950 px-4 py-3 transition hover:border-slate-700 hover:bg-slate-900"
                >
                  <div>
                    <p className="text-sm font-semibold text-white">{link.label}</p>
                    <p className="mt-1 text-xs text-slate-400">{link.value}</p>
                  </div>
                  <ExternalLink size={16} className="mt-0.5 shrink-0 text-slate-400" />
                </a>
              ))}
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
