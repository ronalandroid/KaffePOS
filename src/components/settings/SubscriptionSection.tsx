/* eslint-disable @typescript-eslint/no-explicit-any */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Clock3, ExternalLink, History, RefreshCw, Shield, CreditCard, Calendar } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { getSubscriptions, type SubscriptionPaymentConfig } from '@/lib/backendApi';
import {
  BILLING_CYCLE_LABELS,
  INSTAGRAM_ADMIN_URL,
  type BillingCycle,
  formatDateId,
  formatRupiah,
  getPlanDefinition,
  TRIAL_MESSAGE,
} from '@/lib/subscriptionPlans';
import { buildSubscriptionAccess, type SubscriptionAccess } from '@/lib/subscriptionAccess';
import { isAdminEmail } from '@/lib/admin';
import SubscriptionCheckoutFlow from './SubscriptionCheckoutFlow';
import PricingPage from '../subscription/PricingPage';
import { trackAnalyticsEvent } from '@/lib/analytics';
import { trackOpsEvent } from '@/lib/opsMetrics';

interface SubscriptionSectionProps {
  isPro: boolean;
  profile: any;
  toast: any;
  onRefreshStatus: () => Promise<void>;
}

type SubscriptionRow = {
  id: string;
  plan: string;
  billing_cycle: string;
  status: string;
  activated_at: string;
  expires_at: string | null;
  payment_amount: number | null;
};

type PaymentHistoryRow = {
  id: string;
  plan: string;
  billing_cycle: string;
  amount: number;
  payment_method: string;
  paid_at: string;
  status: string;
  payment_note: string | null;
};

type PendingPaymentRow = {
  id: string;
  plan: string;
  billing_cycle: string;
  amount: number;
  redirect_url: string | null;
  transaction_status: string;
  expires_at: string | null;
  created_at: string;
};

type PaidPlan = 'kopi_susu' | 'signature';
type PaidCycle = Exclude<BillingCycle, 'free'>;

function isPaidPlan(plan: string | null | undefined): plan is PaidPlan {
  return plan === 'kopi_susu' || plan === 'signature';
}

function isPaidCycle(cycle: string | null | undefined): cycle is PaidCycle {
  return cycle === 'monthly' || cycle === 'quarterly' || cycle === 'semiannual' || cycle === 'yearly';
}

function getPaymentStatusLabel(status: string | null | undefined) {
  const normalized = status?.toLowerCase();
  if (normalized === 'settlement' || normalized === 'success') return 'Berhasil';
  if (normalized === 'pending' || normalized === 'capture') return 'Menunggu pembayaran';
  if (normalized === 'expire') return 'Kedaluwarsa';
  if (normalized === 'deny' || normalized === 'cancel' || normalized === 'failure') return 'Gagal';
  if (normalized === 'cancelled') return 'Dibatalkan';
  return status || '-';
}

function getPrimaryCtaLabel({ isTrial, isActivePaid, isExpired, isCancelled }: { isTrial: boolean; isActivePaid: boolean; isExpired: boolean; isCancelled: boolean }) {
  if (isTrial) return 'Upgrade ke Signature';
  if (isActivePaid) return 'Perpanjang Langganan';
  if (isExpired || isCancelled) return 'Aktifkan Kembali';
  return 'Langganan Sekarang';
}

function getSubscriptionStatusLabel({ hasPendingPayment, isTrial, isActivePaid, isExpired, isCancelled }: { hasPendingPayment: boolean; isTrial: boolean; isActivePaid: boolean; isExpired: boolean; isCancelled: boolean }) {
  if (hasPendingPayment) return 'Menunggu Pembayaran';
  if (isTrial) return 'Trial Signature Aktif';
  if (isActivePaid) return 'Langganan Aktif';
  if (isExpired) return 'Masa Aktif Habis';
  if (isCancelled) return 'Lisensi Dibatalkan';
  return 'Paket Gratis';
}

function PendingPaymentNotice({ payment }: { payment: PendingPaymentRow }) {
  return (
    <div className="flex items-start gap-4 rounded-3xl border border-amber-100 bg-amber-50 p-5 animate-in fade-in duration-300">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-amber-200/50 text-amber-600">
        <Clock3 size={20} className="animate-pulse" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-black text-amber-900">Transaksi Mayar Sedang Diverifikasi</p>
        <p className="mt-1 break-words text-xs font-medium text-amber-700 leading-relaxed">
          Kami sedang menunggu konfirmasi pembayaran untuk paket {getPlanDefinition(payment.plan).name} ({BILLING_CYCLE_LABELS[(payment.billing_cycle as BillingCycle) || 'monthly']}) sebesar {formatRupiah(payment.amount)}.
        </p>
        <p className="mt-2 text-xs font-bold text-amber-800">
          <span>Lisensi belum aktif sampai pembayaran sukses.</span>
          <span className="block mt-1">Status pembayaran sedang diverifikasi otomatis oleh callback aman Mayar. Anda dapat merefresh halaman jika pembayaran sudah diselesaikan.</span>
        </p>
        {payment.redirect_url && (
          <div className="mt-4 flex flex-wrap gap-2">
            <a
              href={payment.redirect_url}
              className="inline-flex h-10 items-center gap-2 rounded-xl bg-amber-700 px-4 text-xs font-black text-white shadow-sm transition-[transform,background-color] motion-reduce:transition-none active:scale-95 hover:bg-amber-800"
            >
              Lanjutkan Pembayaran
              <ExternalLink size={16} />
            </a>
          </div>
        )}
      </div>
    </div>
  );
}

function FailedPaymentNotice({ payment }: { payment: PendingPaymentRow }) {
  return (
    <div className="flex items-start gap-4 rounded-3xl border border-red-100 bg-red-50 p-5 animate-in fade-in duration-300">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-red-200/50 text-red-600">
        <AlertCircle size={20} />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-black text-red-950">Transaksi Terakhir Belum Berhasil</p>
        <p className="mt-1 break-words text-xs font-medium text-red-900 leading-relaxed">
          Pembayaran untuk paket {getPlanDefinition(payment.plan).name} sebesar {formatRupiah(payment.amount)} dibatalkan, ditolak, atau telah kedaluwarsa.
        </p>
        <p className="mt-2 text-xs font-bold text-red-800">
          Silakan buat transaksi baru jika Anda ingin mengaktifkan langganan KaffePOS. Hubungi tim dukungan KaffePOS jika Anda mengalami kendala pembayaran.
        </p>
      </div>
    </div>
  );
}

function PaymentHistoryList({ entries }: { entries: PaymentHistoryRow[] }) {
  if (entries.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-slate-300">
        <History size={24} className="mb-3 opacity-20" />
        <p className="text-xs font-bold uppercase tracking-widest">Belum ada catatan pembayaran</p>
      </div>
    );
  }
  return (
    <>
      {entries.map((entry) => {
        const plan = getPlanDefinition(entry.plan);
        return (
          <div key={entry.id} className="group flex min-w-0 flex-col gap-3 rounded-2xl border border-slate-50 bg-slate-50/50 p-4 transition-[background-color,border-color,box-shadow] hover:bg-white hover:border-slate-200 hover:shadow-sm sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-4">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white shadow-sm border border-slate-100">
                <CreditCard size={20} className="text-slate-400" />
              </div>
              <div className="min-w-0">
                <p className="truncate font-black text-slate-800 text-sm">{plan.name}</p>
                <p className="text-[10px] font-bold text-slate-400 uppercase tracking-tight">
                  {formatDateId(entry.paid_at)} · {BILLING_CYCLE_LABELS[(entry.billing_cycle as BillingCycle) || 'monthly']}
                </p>
              </div>
            </div>
            <div className="shrink-0 text-left sm:text-right">
              <p className="font-black text-slate-900 text-sm">{formatRupiah(entry.amount)}</p>
              <p className="text-[9px] font-black uppercase tracking-widest text-emerald-600">
                {getPaymentStatusLabel(entry.status)}
              </p>
            </div>
          </div>
        );
      })}
    </>
  );
}

export default function SubscriptionSection({ isPro, profile, toast, onRefreshStatus }: SubscriptionSectionProps) {
  const navigate = useNavigate();
  const auth = useAuth() as ReturnType<typeof useAuth> & { subscriptionAccess?: SubscriptionAccess };
  const { user } = auth;
  const subscriptionAccess = auth.subscriptionAccess ?? buildSubscriptionAccess(profile);
  const [currentSubscription, setCurrentSubscription] = useState<SubscriptionRow | null>(null);
  const [paymentHistory, setPaymentHistory] = useState<PaymentHistoryRow[]>([]);
  const [pendingPayments, setPendingPayments] = useState<PendingPaymentRow[]>([]);
  const [paymentConfig, setPaymentConfig] = useState<SubscriptionPaymentConfig | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [checkoutPlan, setCheckoutPlan] = useState<PaidPlan>('signature');
  const [checkoutCycle, setCheckoutCycle] = useState<PaidCycle>('monthly');
  const [pricingCycle, setPricingCycle] = useState<PaidCycle>('yearly');
  const billingNoticeShown = useRef(false);

  const loadSubscriptionData = useCallback(async () => {
    if (!user?.id) return;
    setLoading(true);
    try {
      const response = await getSubscriptions();
      setCurrentSubscription(response.currentSubscription || null);
      setPaymentHistory(response.paymentHistory || []);
      setPendingPayments(response.pendingPayments || []);
      setPaymentConfig(response.paymentConfig || null);
    } catch {
      toast.showToast('Gagal memuat data lisensi.', 'error');
    } finally {
      setLoading(false);
    }
  }, [user?.id, toast]);

  useEffect(() => {
    loadSubscriptionData();
  }, [loadSubscriptionData]);

  useEffect(() => {
    if (!user?.id || billingNoticeShown.current || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const billing = params.get('billing');
    if (!billing) return;

    billingNoticeShown.current = true;
    if (billing === 'success' || billing === 'mayar-return') {
      toast.showToast('Menunggu konfirmasi pembayaran. Lisensi aktif setelah callback terverifikasi.', 'info');
      trackAnalyticsEvent('payment_returned', { source: 'subscription_return', payment_provider: params.get('provider') || 'mayar' });
      void trackOpsEvent({
        event_name: 'payment_started',
        status: 'success',
        metadata: { source: 'subscription_return', paymentProvider: params.get('provider') || 'mayar' },
      });
    }
    if (billing === 'pending') toast.showToast('Menunggu konfirmasi pembayaran.', 'info');
    if (billing === 'failed') toast.showToast('Pembayaran gagal atau dibatalkan.', 'warning');

    onRefreshStatus().catch(() => {});
    loadSubscriptionData().catch(() => {});
    params.delete('billing');
    const nextSearch = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`);
    // One-shot billing-return handler, guarded by billingNoticeShown. Keyed on user id only;
    // onRefreshStatus / loadSubscriptionData are invoked imperatively, not re-subscribed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  useEffect(() => {
    if (!user?.id) return;
    const poll = setInterval(() => {
      loadSubscriptionData().catch(() => {});
    }, 30_000);
    return () => { clearInterval(poll); };
  }, [user?.id, loadSubscriptionData]);

  const expiryDate = currentSubscription?.expires_at ? new Date(currentSubscription.expires_at) : null;
  const daysRemaining = expiryDate ? Math.ceil((expiryDate.getTime() - Date.now()) / 86_400_000) : null;
  const isExpired = currentSubscription?.status === 'expired' || (!!expiryDate && expiryDate.getTime() <= Date.now());
  const isCancelled = currentSubscription?.status === 'cancelled';
  const hasLegacyPaidAccess = Boolean(isPro && !currentSubscription && isPaidPlan(profile?.pro_plan));
  const isActivePaid = Boolean(
    (currentSubscription && currentSubscription.status === 'active' && !isExpired && !isCancelled && isPaidPlan(currentSubscription.plan)) ||
    hasLegacyPaidAccess,
  );
  const isTrial = subscriptionAccess.isTrial || (currentSubscription?.plan === 'secangkir' && currentSubscription.status === 'active' && !isExpired);
  const activePlanId = currentSubscription && isActivePaid && isPaidPlan(currentSubscription.plan)
    ? currentSubscription.plan
    : hasLegacyPaidAccess && isPaidPlan(profile?.pro_plan)
      ? profile.pro_plan
      : 'secangkir';
  const activePlan = getPlanDefinition(activePlanId);
  const activeCycle = currentSubscription?.billing_cycle || (activePlan.isFree ? 'free' : 'monthly');
  const expiringSoon = (isActivePaid || isTrial) && daysRemaining !== null && daysRemaining <= 7;
  const paidHistory = useMemo(() => paymentHistory.filter((entry) => entry.amount > 0), [paymentHistory]);
  const activePendingPayment = useMemo(
    () => pendingPayments.find((entry) => ['pending', 'capture', 'unknown'].includes(entry.transaction_status)) || null,
    [pendingPayments],
  );
  const failedPayment = useMemo(
    () => pendingPayments.find((entry) => ['deny', 'cancel', 'cancelled', 'expire', 'expired', 'failure', 'failed'].includes(entry.transaction_status)) || null,
    [pendingPayments],
  );
  const onlinePaymentAvailable = paymentConfig?.onlinePaymentAvailable === true;
  const paymentModeMessage = paymentConfig?.message || 'Pembayaran online belum dibuka. Aktivasi sementara dibantu admin.';

  const primaryCta = getPrimaryCtaLabel({ isTrial, isActivePaid, isExpired, isCancelled });

  const statusLabel = getSubscriptionStatusLabel({
    hasPendingPayment: Boolean(activePendingPayment),
    isTrial,
    isActivePaid,
    isExpired,
    isCancelled,
  });

  const openCheckout = (plan?: PaidPlan, cycle?: PaidCycle) => {
    if (!onlinePaymentAvailable) {
      toast.showToast('Pembayaran online belum aktif. Admin akan membantu aktivasi lisensi.', 'info');
      window.open(INSTAGRAM_ADMIN_URL, '_blank', 'noopener,noreferrer');
      return;
    }

    const fallbackPlan = isPaidPlan(currentSubscription?.plan) ? currentSubscription.plan : 'signature';
    const fallbackCycle = isPaidCycle(currentSubscription?.billing_cycle) ? currentSubscription.billing_cycle : 'monthly';
    setCheckoutPlan(plan ?? fallbackPlan);
    setCheckoutCycle(cycle ?? fallbackCycle);
    setCheckoutOpen(true);
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshStatus();
      await loadSubscriptionData();
      toast.showToast('Status lisensi berhasil diperbarui.', 'success');
    } catch {
      toast.showToast('Gagal sinkron status lisensi.', 'error');
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="kaffe-responsive-surface space-y-6">
      <div>
        <p className="text-xs font-black uppercase tracking-[0.22em] text-slate-400">Billing dan Langganan</p>
        <h2 className="mt-1 text-xl font-black text-slate-900">Paket Aktif</h2>
      </div>

      <div className="rounded-2xl border border-slate-100 bg-slate-50/50 p-4">
        <p className="text-[11px] font-bold leading-relaxed text-slate-500">
          <strong>Sistem Pembayaran KaffePOS:</strong> Pembayaran paket/langganan diproses melalui gerbang pembayaran resmi. Setelah checkout, Anda akan diarahkan ke halaman pembayaran yang aman. Status lisensi diperbarui otomatis setelah pembayaran sukses dikonfirmasi oleh server.
        </p>
      </div>

      {/* ── KARTU STATUS UTAMA ── */}
      <div className="kaffe-subscription-card relative overflow-hidden rounded-[32px] p-6 md:p-8">
        <div className="relative flex min-w-0 flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[10px] font-black uppercase tracking-widest ${
                isActivePaid ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-100' : 'bg-orange-50 text-orange-700 ring-1 ring-orange-100'
              }`}>
                <div className={`h-1.5 w-1.5 rounded-full ${isActivePaid ? 'bg-emerald-500 animate-pulse' : 'bg-orange-500'}`} />
                {statusLabel}
              </span>
              {loading && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-white/80 px-3 py-1 text-[10px] font-black uppercase tracking-widest text-slate-600 ring-1 ring-slate-100">
                  <RefreshCw size={16} className="animate-spin" />
                  Sinkron
                </span>
              )}
              {activePendingPayment && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-3 py-1 text-[10px] font-black uppercase tracking-widest text-amber-700 ring-1 ring-amber-100">
                  <Clock3 size={16} />
                  Menunggu
                </span>
              )}
            </div>
            <h3 className="mt-4 break-words text-3xl font-black text-slate-900 md:text-4xl">
              {activePlan.name}
            </h3>
            <p className="mt-2 max-w-md text-sm font-medium text-slate-600 leading-relaxed">
              {isTrial ? TRIAL_MESSAGE : activePlan.description}
            </p>
          </div>

          <div className="kaffe-subscription-detail-panel flex shrink-0 flex-col gap-2 rounded-3xl p-5 min-w-0 w-full lg:min-w-[240px] lg:w-auto">
            <div className="flex min-w-0 items-center justify-between gap-4">
              <div className="flex items-center gap-2 text-slate-500">
                <Calendar size={16} />
                <span className="text-[11px] font-black uppercase tracking-wider">Masa Aktif</span>
              </div>
              <span className="min-w-0 break-words text-right text-[11px] font-black text-slate-900">{expiryDate ? formatDateId(expiryDate) : 'Selamanya'}</span>
            </div>
            <div className="flex min-w-0 items-center justify-between gap-4 border-t border-orange-100/70 pt-2">
              <div className="flex items-center gap-2 text-slate-500">
                <CreditCard size={16} />
                <span className="text-[11px] font-black uppercase tracking-wider">Metode</span>
              </div>
              <span className="min-w-0 break-words text-right text-[11px] font-black text-slate-900">{BILLING_CYCLE_LABELS[(activeCycle as BillingCycle) || 'free']}</span>
            </div>
            {expiryDate && (
              <div className="mt-3 overflow-hidden rounded-full bg-orange-100 h-1.5">
                <div
                  className={`h-full rounded-full transition-[width,background-color] duration-1000 motion-reduce:transition-none ${expiringSoon ? 'bg-orange-500' : 'bg-emerald-500'}`}
                  style={{ width: `${Math.max(5, Math.min(100, (daysRemaining || 0) / 30 * 100))}%` }}
                />
              </div>
            )}
            {expiryDate && (
              <p className={`mt-1 text-center text-[10px] font-black uppercase tracking-widest ${expiringSoon ? 'text-orange-600' : 'text-slate-500'}`}>
                {isTrial ? `Trial tersisa ${daysRemaining} hari` : `${daysRemaining} Hari Tersisa`}
              </p>
            )}
          </div>
        </div>

        <div className="relative mt-8 flex flex-col gap-3 sm:flex-row">
          <button type="button"
            onClick={() => openCheckout()}
            className="kaffe-gradient-cta group inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl px-6 text-sm font-black transition-[transform,box-shadow,filter] motion-reduce:transition-none active:scale-95"
          >
            {primaryCta}
          </button>
          <button type="button"
            onClick={handleRefresh}
            className="inline-flex h-12 items-center justify-center gap-2 rounded-2xl border border-orange-100 bg-white px-6 text-sm font-black text-slate-800 shadow-sm transition-[transform,border-color,color] motion-reduce:transition-none active:scale-95 hover:border-orange-200 hover:text-orange-700"
          >
            <RefreshCw size={20} className={refreshing ? 'animate-spin' : ''} />
            {refreshing ? 'Sinkron...' : 'Refresh Status'}
          </button>
        </div>
      </div>

      {/* ── ALERTS & NOTICES ── */}
      {(expiringSoon || activePendingPayment || failedPayment || !onlinePaymentAvailable) && (
        <div className="space-y-3">
          {activePendingPayment && <PendingPaymentNotice payment={activePendingPayment} />}

          {failedPayment && <FailedPaymentNotice payment={failedPayment} />}

          {expiringSoon && (
            <div className="flex items-center gap-4 rounded-3xl border border-orange-100 bg-orange-50 p-5">
              <AlertCircle size={20} className="text-orange-500" />
              <p className="text-sm font-bold text-orange-800">
                {isTrial
                  ? <>Trial Signature tersisa <span className="font-black underline">{daysRemaining} hari</span>. Upgrade kapan saja untuk tetap memakai fitur premium setelah trial.</>
                  : <>Langganan akan habis dalam <span className="font-black underline">{daysRemaining} hari</span>. Perpanjang sekarang untuk menjaga operasional toko tetap lancar.</>}
              </p>
            </div>
          )}

          {!onlinePaymentAvailable && (
            <div className="rounded-3xl border border-orange-100 bg-orange-50 p-5">
              <p className="text-sm font-black text-orange-950">Info Pembayaran Online</p>
              <p className="mt-1 text-xs font-medium text-orange-900 leading-relaxed">{paymentModeMessage}</p>
            </div>
          )}
        </div>
      )}

      {/* ── PLAN COMPARISON / SELECTION ── */}
      <PricingPage
        selectedCycle={pricingCycle}
        onCycleChange={setPricingCycle}
        activePlanId={activePlan.id}
        isActivePaid={isActivePaid}
        isTrial={isTrial}
        trialDaysRemaining={subscriptionAccess.daysRemaining}
        onSelectPlan={(plan, cycle) => {
          if (plan === 'secangkir') {
            toast.showToast('Paket Secangkir aktif otomatis untuk akun gratis.', 'info');
            return;
          }
          if (!isPaidPlan(plan)) return;
          openCheckout(plan, cycle as PaidCycle);
        }}
        ctaLabel={(plan) => (plan === 'secangkir' ? 'Mulai Gratis' : `Pilih ${getPlanDefinition(plan).shortName}`)}
      />

      {/* ── FOOTER ACTIONS ── */}
      <div className="flex flex-col gap-3 sm:flex-row">
        <button type="button"
          onClick={() => setShowHistory((v) => !v)}
          className="flex h-14 flex-1 items-center justify-center gap-3 rounded-2xl border border-slate-200 bg-white px-6 text-sm font-black text-slate-700 shadow-sm transition-transform motion-reduce:transition-none active:scale-95"
        >
          <History size={20} />
          {showHistory ? 'Tutup Riwayat' : 'Lihat Riwayat Pembayaran'}
        </button>
        {isAdminEmail(profile?.email) && (
          <button type="button"
            onClick={() => navigate('/admin')}
            className="flex h-14 items-center justify-center gap-2 rounded-2xl bg-slate-100 px-6 text-xs font-bold text-slate-500 transition-transform motion-reduce:transition-none active:scale-95"
          >
            <Shield size={16} />
            Internal Admin
          </button>
        )}
      </div>

      {/* ── HISTORY LIST ── */}
      {showHistory && (
        <div className="animate-in fade-in slide-in-from-top-4 duration-300 rounded-[32px] border border-slate-200 bg-white p-6 shadow-sm">
          <div className="mb-6 flex items-center justify-between">
            <h4 className="text-lg font-black text-slate-800">Riwayat Transaksi</h4>
            <span className="rounded-full bg-slate-100 px-3 py-1 text-[10px] font-black text-slate-500 uppercase tracking-widest">
              {paidHistory.length} Transaksi
            </span>
          </div>

          <div className="space-y-3">
            <PaymentHistoryList entries={paidHistory} />
          </div>
        </div>
      )}

      <SubscriptionCheckoutFlow
        open={checkoutOpen}
        plan={checkoutPlan}
        billingCycle={checkoutCycle}
        onClose={() => setCheckoutOpen(false)}
        toast={toast}
      />
    </div>
  );
}
