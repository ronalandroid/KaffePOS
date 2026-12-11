export type SubscriptionPlanId = 'secangkir' | 'kopi_susu' | 'signature' | 'founder';
export type BillingCycle = 'free' | 'monthly' | 'quarterly' | 'semiannual' | 'yearly';
export type SubscriptionStatusType = 'active' | 'expired' | 'cancelled' | 'pending';

export interface PlanPriceMap {
  free?: number;
  monthly?: number;
  quarterly?: number;
  semiannual?: number;
  yearly?: number;
}

export interface SubscriptionPlanDefinition {
  id: SubscriptionPlanId;
  name: string;
  shortName: string;
  badge: string;
  accentClass: string;
  accentSoftClass: string;
  gradient: string;
  prices: PlanPriceMap;
  features: string[];
  description: string;
  audience: string;
  isFree?: boolean;
}

export const INSTAGRAM_ADMIN_URL = 'https://instagram.com/kaffepos';
export const RENEWAL_URL = 'https://kaffepos.my.id/perpanjang';
export const TRIAL_DAYS = 14;
export const TRIAL_GRACE_DAYS = 3;
export const TRIAL_MESSAGE = 'Gratis 14 hari dengan semua fitur Signature. Setelah itu akun kembali ke Secangkir gratis sampai kamu memilih paket berbayar.';
export const PRICING_MAIN_HEADLINE = 'Coba KaffePOS gratis 14 hari dengan semua fitur';
export const PRICING_SUB_HEADLINE = 'Pakai misi tim, analisis penjualan, dan Kopi Passport selama 14 hari tanpa bayar. Paket berbayar mulai Rp49.000/bulan, dan kamu yang memilih kapan mulai bayar.';
export const SIGNATURE_TAGLINE = 'Misi dan peringkat tim, analisis penjualan, Kopi Passport lengkap, dan multi kasir.';
export const ACTIVE_SUBSCRIPTION_PLAN_IDS: SubscriptionPlanId[] = ['secangkir', 'kopi_susu', 'signature'];

export const SUBSCRIPTION_PLANS: Record<SubscriptionPlanId, SubscriptionPlanDefinition> = {
  secangkir: {
    id: 'secangkir',
    name: 'Secangkir',
    shortName: 'Secangkir',
    badge: 'Trial 14 hari',
    accentClass: 'text-orange-700',
    accentSoftClass: 'bg-orange-50 border-orange-200',
    gradient: 'linear-gradient(135deg,#FF6A00 0%,#FF8A1C 100%)',
    prices: { free: 0 },
    description: TRIAL_MESSAGE,
    audience: 'Gratis 14 hari, semua fitur',
    isFree: true,
    features: [
      'Semua fitur Signature selama 14 hari',
      'Kasir, stok dan resep, layar dapur (KDS), dan laporan lengkap',
      'Misi harian, badge, dan peringkat tim',
      'Kopi Passport lengkap',
      'Analisis penjualan dan pusat notifikasi',
      'Kembali ke Secangkir gratis setelah trial, tanpa tagihan otomatis',
    ],
  },
  kopi_susu: {
    id: 'kopi_susu',
    name: 'Kopi Susu',
    shortName: 'Kopi Susu',
    badge: 'Cafe kecil',
    accentClass: 'text-amber-700',
    accentSoftClass: 'bg-amber-50 border-amber-200',
    gradient: 'linear-gradient(135deg,#b45309 0%,#f59e0b 100%)',
    prices: { monthly: 49000, quarterly: 129000, semiannual: 249000, yearly: 449000 },
    description: 'Transaksi tanpa batas, cetak dari browser, Kopi Passport dasar, dan laporan lengkap. Mulai Rp49.000/bulan.',
    audience: 'Untuk cafe dengan satu kasir',
    features: [
      'Transaksi tanpa batas',
      'Cetak browser',
      'Stok dan resep',
      'Layar dapur (KDS)',
      'Kopi Passport dasar',
    ],
  },
  signature: {
    id: 'signature',
    name: 'Signature',
    shortName: 'Signature',
    badge: 'Multi kasir',
    accentClass: 'text-orange-700',
    accentSoftClass: 'bg-orange-50 border-orange-200',
    gradient: 'linear-gradient(135deg,#9a3412 0%,#f97316 100%)',
    prices: { monthly: 129000, quarterly: 349000, semiannual: 649000, yearly: 1199000 },
    description: SIGNATURE_TAGLINE,
    audience: 'Untuk outlet dengan beberapa kasir',
    features: [
      'Semua fitur Kopi Susu',
      'Misi harian, badge, dan peringkat tim',
      'Kopi Passport lengkap',
      'Analisis penjualan',
      'Pusat notifikasi',
      'Multi kasir dengan sesi per kasir',
    ],
  },
  founder: {
    id: 'founder',
    name: 'Founder',
    shortName: 'Founder',
    badge: 'Multi outlet',
    accentClass: 'text-slate-100',
    accentSoftClass: 'bg-slate-900 border-slate-700',
    gradient: 'linear-gradient(135deg,#0f172a 0%,#334155 100%)',
    prices: { monthly: 249000, quarterly: 679000, semiannual: 1249000, yearly: 2299000 },
    description: 'Semua fitur Signature, ditambah multi outlet, pendamping khusus, dan bantuan penyiapan awal.',
    audience: 'Untuk cafe dengan beberapa cabang',
    features: [
      'Semua fitur Signature',
      'Multi outlet',
      'Pendamping khusus',
      'Bantuan penyiapan awal',
      'Tinjauan operasional berkala',
      'Prioritas saat onboarding',
    ],
  },
};

export const BILLING_CYCLE_LABELS: Record<BillingCycle, string> = {
  free: 'Gratis',
  monthly: '1 Bulan',
  quarterly: '3 Bulan',
  semiannual: '6 Bulan',
  yearly: '12 Bulan',
};

export const PAID_BILLING_CYCLES: Exclude<BillingCycle, 'free'>[] = ['monthly', 'quarterly', 'semiannual', 'yearly'];
export const ACTIVE_PAID_PLAN_IDS: Exclude<SubscriptionPlanId, 'secangkir'>[] = ['kopi_susu', 'signature'];

export function getPlanDefinition(plan: string | null | undefined): SubscriptionPlanDefinition {
  return SUBSCRIPTION_PLANS[(plan as SubscriptionPlanId) || 'secangkir'] || SUBSCRIPTION_PLANS.secangkir;
}

export function getBillingCycleLabel(cycle: string | null | undefined): string {
  return BILLING_CYCLE_LABELS[(cycle as BillingCycle) || 'monthly'] || BILLING_CYCLE_LABELS.monthly;
}

export function formatRupiah(amount: number | null | undefined): string {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    minimumFractionDigits: 0,
  }).format(amount || 0);
}

export function getPlanPrice(plan: string | null | undefined, cycle: string | null | undefined): number {
  const planDef = getPlanDefinition(plan);
  const key = (cycle as BillingCycle) || (planDef.isFree ? 'free' : 'monthly');
  return planDef.prices[key] ?? 0;
}

export function getDurationDays(cycle: BillingCycle): number | null {
  if (cycle === 'free') return null;
  if (cycle === 'monthly') return 30;
  if (cycle === 'quarterly') return 90;
  if (cycle === 'semiannual') return 180;
  return 365;
}

export function getBillingCycleMonths(cycle: BillingCycle): number {
  if (cycle === 'quarterly') return 3;
  if (cycle === 'semiannual') return 6;
  if (cycle === 'yearly') return 12;
  return 1;
}

export function getMonthlyEquivalent(plan: SubscriptionPlanId, cycle: BillingCycle): number {
  const price = getPlanPrice(plan, cycle);
  return Math.round(price / getBillingCycleMonths(cycle));
}

export function getPlanSavingsPercent(plan: SubscriptionPlanId, cycle: BillingCycle): number {
  if (cycle === 'free' || cycle === 'monthly') return 0;
  const monthly = getPlanPrice(plan, 'monthly');
  const current = getPlanPrice(plan, cycle);
  const baseline = monthly * getBillingCycleMonths(cycle);
  if (!monthly || !baseline) return 0;
  return Math.max(0, Math.round(((baseline - current) / baseline) * 100));
}

export function calculateExpiryDate(cycle: BillingCycle, fromDate = new Date()): Date | null {
  const days = getDurationDays(cycle);
  if (!days) return null;
  const expiresAt = new Date(fromDate);
  expiresAt.setDate(expiresAt.getDate() + days);
  return expiresAt;
}

export function formatDateId(value: string | Date | null | undefined): string {
  if (!value) return '-';
  const date = value instanceof Date ? value : new Date(value);
  return date.toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}
