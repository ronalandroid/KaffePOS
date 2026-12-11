import { useEffect, useMemo, useState } from 'react';
import { Award, CheckCircle2, ChevronRight, Coffee, CalendarCheck, Lock, Volume2, VolumeX } from 'lucide-react';
import { useStore } from '@/hooks/useStore';
import { getStaffPerformance, type StaffPerformanceResponse } from '@/lib/backendApi';
import { normalizeUserRole, type UserRole } from '@/lib/accessControl';
import {
  buildStaffPersonalProfileStats,
  type StaffBadge,
  type StaffChallenge,
} from '@/lib/gamification';
import { deriveLocalChallengeProgress } from '@/lib/challenges';
import { dispatchCelebrationOnce, isCelebrationSoundEnabled, setCelebrationSoundEnabled } from '@/lib/celebration';
import type { Profile } from '@/types';

const fRp = (value: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    minimumFractionDigits: 0,
  }).format(value || 0);

const fNum = (value: number) => new Intl.NumberFormat('id-ID').format(value || 0);

function ProgressBar({ value }: { value: number }) {
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
      <div
        className="kaffe-progress-bar h-full rounded-full bg-[#FF6A00] transition-[width] motion-reduce:transition-none duration-700 ease-out"
        style={{ width: `${Math.max(0, Math.min(value, 100))}%` }}
      />
    </div>
  );
}

function LevelProgress({
  level,
  label,
  points,
  progress,
  nextLabel,
}: {
  level: number;
  label: string;
  points: number;
  progress: number;
  nextLabel: string;
}) {
  return (
    <div
      className="rounded-2xl border border-orange-100 bg-orange-50/70 p-4 sm:p-5"
      title="Kemajuan level dihitung dari poin transaksi, misi, dan badge yang sudah diraih."
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-[10px] font-black uppercase tracking-widest text-orange-700">Kemajuan level</p>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <span className="font-display text-4xl font-extrabold leading-none text-slate-900">Lv {level}</span>
            <span className="pb-1 text-sm font-black text-orange-700">{label}</span>
          </div>
        </div>
        <div className="rounded-2xl border border-orange-100 bg-white px-3 py-2 text-right shadow-sm">
          <p className="font-display text-xl font-extrabold text-slate-900">{fNum(points)}</p>
          <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">Poin</p>
        </div>
      </div>
      <div className="mt-5">
        <div className="mb-2 flex items-center justify-between gap-3 text-[11px] font-black uppercase tracking-wider text-slate-500">
          <span>{nextLabel}</span>
          <span>{progress}%</span>
        </div>
        <ProgressBar value={progress} />
      </div>
    </div>
  );
}

function StreakCounter({ value }: { value: number }) {
  return (
    <div
      className="rounded-xl border border-orange-100 bg-orange-50/70 p-4"
      title="Bertambah satu setiap hari yang ada transaksinya, dan kembali ke nol jika terlewat sehari."
    >
      <CalendarCheck size={20} className="mb-3 text-orange-700" aria-hidden="true" />
      <p className="font-display text-2xl font-extrabold text-slate-900">{value} hari</p>
      <p className="mt-1 text-[11px] font-black uppercase tracking-wider text-slate-500">Hari berturut-turut</p>
    </div>
  );
}

function StatCard({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub: string;
}) {
  return (
    <div className="kaffe-metric-card p-4 transition-[transform,box-shadow] motion-reduce:transition-none duration-300 hover:-translate-y-0.5 hover:shadow-[var(--brand-panel-shadow-hover)]">
      <p className="mb-3 min-w-0 text-[12px] font-semibold text-slate-600">{label}</p>
      <p className="font-display text-xl font-extrabold leading-tight text-slate-900">{value}</p>
      <p className="mt-2 text-[11px] font-semibold text-slate-500">{sub}</p>
    </div>
  );
}

function BadgeCard({ badge }: { badge: StaffBadge }) {
  const Icon = badge.unlocked ? Award : Lock;
  const progress = Math.round((badge.progress / Math.max(badge.target, 1)) * 100);

  return (
    <div
      className={`relative overflow-hidden rounded-xl border p-4 transition-transform motion-reduce:transition-none duration-300 hover:-translate-y-0.5 ${
        badge.unlocked
          ? 'border-orange-100 bg-orange-50/60 shadow-sm'
          : 'border-slate-100 bg-slate-50/70'
      }`}
      title={badge.unlocked ? `${badge.name} sudah diraih.` : `${badge.name}: ${badge.progress} dari ${badge.target}.`}
    >
      <div className="mb-3 flex items-start justify-between gap-3">
        <Icon size={20} className={badge.unlocked ? 'text-orange-700' : 'text-slate-500'} aria-hidden="true" />
        {badge.unlocked ? (
          <span className="relative rounded-full bg-white px-2 py-1 text-[10px] font-black uppercase tracking-wider text-orange-700 ring-1 ring-orange-100">
            Diraih
          </span>
        ) : (
          <span className="rounded-full bg-white px-2 py-1 text-[10px] font-black uppercase tracking-wider text-slate-400">
            {badge.progress}/{badge.target}
          </span>
        )}
      </div>
      <p className="text-sm font-black text-slate-900">{badge.name}</p>
      <p className="mt-1 min-h-[36px] text-xs font-semibold leading-relaxed text-slate-500">{badge.description}</p>
      <div className="mt-3">
        <ProgressBar value={progress} />
      </div>
    </div>
  );
}

function RankBadge({ rank }: { rank: number }) {
  const medalClass = rank === 1
    ? 'border-orange-100 bg-orange-50 text-orange-700'
    : 'border-slate-100 bg-white text-slate-600';
  return (
    <div
      className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border text-sm font-black ${medalClass}`}
      title={`Peringkat ${rank}`}
    >
      {rank}
    </div>
  );
}

function ChallengeRow({ challenge }: { challenge: StaffChallenge }) {
  const progress = Math.round((Math.min(challenge.current, challenge.target) / Math.max(challenge.target, 1)) * 100);
  const currentLabel = challenge.code === 'revenue-500k' ? fRp(challenge.current) : fNum(challenge.current);
  const targetLabel = challenge.code === 'revenue-500k' ? fRp(challenge.target) : fNum(challenge.target);

  return (
    <div
      className="rounded-xl border border-slate-100 bg-white p-4 shadow-sm transition-[transform,box-shadow] motion-reduce:transition-none duration-300 hover:-translate-y-0.5 hover:shadow-[var(--brand-panel-shadow-hover)]"
      title="Misi selesai otomatis saat target transaksi atau performa harian terpenuhi."
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="mb-1 flex items-center gap-2">
            <p className="text-sm font-black text-slate-900">{challenge.title}</p>
            {challenge.completed ? <CheckCircle2 size={16} className="shrink-0 text-emerald-600" /> : null}
          </div>
          <p className="text-xs font-semibold leading-relaxed text-slate-500">{challenge.description}</p>
        </div>
        <span className="shrink-0 rounded-full border border-orange-100 bg-orange-50 px-3 py-1 text-[10px] font-black uppercase tracking-wider text-orange-700">
          +{challenge.rewardPoints}
        </span>
      </div>
      <div className="mt-4">
        <div className="mb-2 flex flex-col gap-1 text-[11px] font-black uppercase tracking-wider text-slate-400 sm:flex-row sm:items-center sm:justify-between">
          <span>Kemajuan</span>
          <span>{currentLabel} / {targetLabel}</span>
        </div>
        <ProgressBar value={progress} />
      </div>
    </div>
  );
}

function PerformanceLoadingState() {
  return (
    <div className="kaffe-app-bg kaffe-responsive-surface flex-1 min-h-0 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-5 sm:px-6 lg:px-8">
        <header>
          <div className="h-3 w-28 animate-pulse rounded-full bg-orange-100" />
          <div className="mt-3 h-8 w-48 animate-pulse rounded-xl bg-slate-100" />
          <div className="mt-2 h-4 w-64 max-w-full animate-pulse rounded-full bg-slate-100" />
        </header>
        <section className="kaffe-panel rounded-2xl p-5 md:p-6">
          <div className="flex items-center justify-center gap-3 py-14 text-sm font-bold text-slate-400">
            <div className="h-7 w-7 animate-spin rounded-full border-2 border-orange-200 border-t-[#FF6A00]" />
            Memuat performa staf...
          </div>
        </section>
        <section className="kaffe-card-grid grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {['points', 'trx', 'revenue', 'badge'].map((item) => (
            <div key={item} className="kaffe-metric-card p-4">
              <div className="h-9 w-9 animate-pulse rounded-lg bg-orange-50" />
              <div className="mt-4 h-5 w-24 animate-pulse rounded-lg bg-slate-100" />
              <div className="mt-3 h-3 w-32 animate-pulse rounded-full bg-slate-100" />
            </div>
          ))}
        </section>
      </div>
    </div>
  );
}

function openPosTab() {
  window.dispatchEvent(new CustomEvent('kaffepos-open-tab', { detail: { tab: 'pos' } }));
}

function EmptyPerformanceState({ isOwner }: { isOwner: boolean }) {
  return (
    <section className="kaffe-panel rounded-2xl border-dashed p-5 md:p-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-4">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-orange-100 bg-orange-50 text-[#FF6A00]">
            <Coffee size={20} />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-black text-slate-900">
              {isOwner ? 'Belum ada performa tim minggu ini' : 'Performa personal masih kosong'}
            </p>
            <p className="mt-1 text-sm font-semibold leading-relaxed text-slate-500">
              {isOwner
                ? 'Data gamifikasi akan muncul setelah kasir mulai menyelesaikan transaksi.'
                : 'Selesaikan transaksi pertama hari ini untuk mulai mengumpulkan poin, streak, dan badge.'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={openPosTab}
          className="inline-flex h-12 shrink-0 items-center justify-center gap-2 rounded-xl bg-[#FF6A00] px-4 text-xs font-black uppercase tracking-wider text-white shadow-[0_12px_26px_rgba(255,106,0,0.18)] transition-transform motion-reduce:transition-none active:scale-95 hover:-translate-y-0.5"
        >
          Buka Kasir
          <ChevronRight size={16} />
        </button>
      </div>
    </section>
  );
}

const OWNER_COPY = {
  eyebrow: 'Performa tim',
  pointsNote: 'Poin tim dari transaksi, misi, dan badge minggu ini.',
  secondaryLabel: 'Staf aktif',
  pointsSub: 'Total poin tim',
  revenueSub: 'Seluruh outlet',
  badgeTitle: 'Badge tim',
  leaderboardTitle: 'Peringkat tim',
};

const STAFF_COPY: typeof OWNER_COPY = {
  eyebrow: 'Performa saya',
  pointsNote: 'Poin bertambah dari transaksi, misi harian, dan badge.',
  secondaryLabel: 'Peringkat saya',
  pointsSub: 'Total poin saya',
  revenueSub: 'Dari transaksi saya',
  badgeTitle: 'Badge',
  leaderboardTitle: 'Peringkat saya',
};

function connectionLabel(syncing: boolean, isOnline: boolean) {
  if (syncing) return 'Menyinkronkan';
  return isOnline ? 'Tersambung' : 'Mode offline';
}

type StaffStats = ReturnType<typeof buildStaffPersonalProfileStats>;

function useServerStaffPerformance(isOnline: boolean, storeId: string | null | undefined, staffName: string) {
  const [serverPerf, setServerPerf] = useState<StaffPerformanceResponse | null>(null);
  useEffect(() => {
    if (!isOnline || !storeId) return;
    let cancelled = false;
    getStaffPerformance(storeId, staffName)
      .then((perf) => { if (!cancelled) setServerPerf(perf); })
      .catch(() => { /* offline/permission — fall back to local windowed computation */ });
    return () => { cancelled = true; };
  }, [isOnline, storeId, staffName]);
  return serverPerf;
}

function useAchievementCelebrations({
  stats,
  isOwner,
  profileId,
  sound,
}: {
  stats: StaffStats;
  isOwner: boolean;
  profileId: string | undefined;
  sound: boolean;
}) {
  useEffect(() => {
    const scopeKey = `${profileId || 'team'}:${isOwner ? 'team' : 'personal'}`;
    if (stats.level > 1) {
      dispatchCelebrationOnce(`level:${scopeKey}:${stats.level}`, {
        kind: 'level',
        title: `Level ${stats.level} tercapai`,
        message: `${stats.staffName} sekarang ${stats.levelLabel}.`,
        sound,
      });
    }

    stats.badges
      .filter((badge) => badge.unlocked)
      .forEach((badge) => {
        dispatchCelebrationOnce(`badge:${scopeKey}:${badge.code}`, {
          kind: 'badge',
          title: badge.name,
          message: badge.description,
          sound,
        });
      });

    if (stats.dailyStreak >= 3) {
      dispatchCelebrationOnce(`streak:${scopeKey}:${stats.dailyStreak}`, {
        kind: 'streak',
        title: `${stats.dailyStreak} hari berturut-turut`,
        message: 'Ada transaksi setiap hari tanpa terlewat.',
        sound,
      });
    }
  }, [isOwner, profileId, sound, stats.badges, stats.dailyStreak, stats.level, stats.levelLabel, stats.staffName]);
}

function LeaderboardList({
  entries,
  isOwner,
  staffName,
}: {
  entries: StaffStats['leaderboard'];
  isOwner: boolean;
  staffName: string;
}) {
  if (entries.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-5 text-center">
        <p className="text-sm font-black text-slate-800">Belum ada peringkat minggu ini</p>
        <p className="mt-1 text-xs font-semibold leading-relaxed text-slate-500">Peringkat muncul setelah transaksi pertama tersimpan.</p>
      </div>
    );
  }
  return (
    <>
      {entries.map((entry) => {
        const active = !isOwner && entry.name === staffName;
        return (
          <div
            key={entry.name}
            className={`flex items-center gap-3 rounded-xl border p-3 ${
              active ? 'border-orange-100 bg-orange-50/70' : 'border-slate-100 bg-slate-50/70'
            }`}
          >
            <RankBadge rank={entry.rank} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-black text-slate-900">{entry.name}</p>
              <p className="text-[11px] font-semibold text-slate-500">{entry.transactions} transaksi</p>
            </div>
            <p className="text-sm font-black text-slate-900">{fNum(entry.points)}</p>
          </div>
        );
      })}
    </>
  );
}

export default function StaffPersonalProfile({ profile, role }: { profile?: Profile | null; role?: UserRole }) {
  const { transactions, syncing, isOnline, storeSettings, loading, activeChallenges, challengeProgress, storeId } = useStore();
  const [soundEnabled, setSoundEnabled] = useState(() => isCelebrationSoundEnabled());
  const resolvedRole = normalizeUserRole(role ?? profile?.role);
  const isOwner = resolvedRole === 'owner_admin';

  // Authoritative lifetime points from the server (full history). The local `transactions`
  // cache is windowed (~500), so without this a cashier's XP/level drifts per device.
  const staffName = profile?.display_name || profile?.username || 'Kasir';
  const serverPerf = useServerStaffPerformance(isOnline, storeId, staffName);
  const lifetimePoints = serverPerf ? (isOwner ? serverPerf.team.points : serverPerf.personal.points) : undefined;
  const mergedChallengeProgress = useMemo(
    () => deriveLocalChallengeProgress({
      challenges: activeChallenges.filter((challenge) => challenge.is_active),
      transactions,
      profile,
      existingProgress: challengeProgress,
    }),
    [activeChallenges, challengeProgress, profile, transactions],
  );
  const challengeRewardPoints = useMemo(
    () => mergedChallengeProgress.reduce((sum, progress) => {
      if (!progress.is_completed) return sum;
      const challenge = activeChallenges.find((entry) => entry.id === progress.challenge_id);
      return sum + (challenge?.points_reward ?? 0);
    }, 0),
    [activeChallenges, mergedChallengeProgress],
  );
  const stats = useMemo(
    () => buildStaffPersonalProfileStats({
      transactions,
      profile,
      scope: isOwner ? 'team' : 'personal',
      bonusPoints: challengeRewardPoints,
      ...(lifetimePoints != null ? { lifetimePoints } : {}),
      ...(isOwner ? { displayName: `Tim ${storeSettings?.store_name || 'Outlet'}` } : {}),
    }),
    [challengeRewardPoints, isOwner, lifetimePoints, profile, storeSettings?.store_name, transactions],
  );
  const unlockedBadges = stats.badges.filter((badge) => badge.unlocked).length;
  const visibleLeaderboard = isOwner
    ? stats.leaderboard.slice(0, 5)
    : stats.leaderboard.filter((entry) => entry.name === stats.staffName).slice(0, 1);
  const levelProgressLabel = stats.isMaxLevel
    ? 'Level maksimal tercapai'
    : `${stats.levelProgress}% menuju ${fNum(stats.nextLevelPoints)} poin`;
  const sound = soundEnabled;
  const copy = isOwner ? OWNER_COPY : STAFF_COPY;

  useAchievementCelebrations({ stats, isOwner, profileId: profile?.id, sound });

  if (loading && transactions.length === 0) {
    return <PerformanceLoadingState />;
  }

  return (
    <div className="kaffe-app-bg kaffe-responsive-surface flex-1 min-h-0 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-6xl animate-in fade-in slide-in-from-bottom-4 duration-500 flex-col gap-5 px-4 py-5 sm:px-6 lg:px-8">
        <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <p className="text-[11px] font-black uppercase tracking-widest text-[#FF6A00]">
              {copy.eyebrow}
            </p>
            <h1 className="font-display mt-1 text-2xl font-extrabold text-slate-900">
              {stats.staffName}
            </h1>
            <p className="mt-1 text-sm font-semibold text-slate-500">
              {storeSettings?.store_name || 'KaffePOS'} · {isOwner ? 'Tampilan pemilik' : `Level ${stats.level} ${stats.levelLabel}`}
            </p>
          </div>
          <div className="flex w-fit items-center gap-2 rounded-xl border border-slate-100 bg-white px-3 py-2 text-xs font-bold text-slate-500 shadow-sm">
            <span className={`h-2 w-2 rounded-full ${isOnline ? 'bg-emerald-500' : 'bg-amber-500'}`} />
            {connectionLabel(syncing, isOnline)}
          </div>
          <button
            type="button"
            onClick={() => {
              const next = !soundEnabled;
              setSoundEnabled(next);
              setCelebrationSoundEnabled(next);
            }}
            className="flex h-10 w-10 items-center justify-center rounded-xl border border-slate-100 bg-white text-slate-500 shadow-sm hover:bg-orange-50 hover:text-[#FF6A00]"
            aria-label={soundEnabled ? 'Matikan suara pencapaian' : 'Aktifkan suara pencapaian'}
            title={soundEnabled ? 'Matikan suara saat ada pencapaian baru' : 'Aktifkan suara saat ada pencapaian baru'}
          >
            {soundEnabled ? <Volume2 size={20} /> : <VolumeX size={20} />}
          </button>
        </header>

        {stats.isEmpty && <EmptyPerformanceState isOwner={isOwner} />}

        <section className="kaffe-panel rounded-2xl p-5 md:p-6">
          <div className="grid gap-5 lg:grid-cols-[1.15fr_0.85fr] lg:items-center">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
              <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-2xl border border-orange-100 bg-orange-50 text-xl font-black text-[#FF6A00] shadow-sm">
                {stats.initials}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-slate-900 px-3 py-1 text-[10px] font-black uppercase tracking-widest text-white">
                    Level {stats.level}
                  </span>
                  <span className="rounded-full border border-orange-100 bg-orange-50 px-3 py-1 text-[10px] font-black uppercase tracking-widest text-orange-700">
                    {stats.levelLabel}
                  </span>
                </div>
                <h2 className="font-display mt-4 text-4xl font-extrabold leading-tight text-slate-900 sm:text-5xl">
                  {fNum(stats.points)} poin
                </h2>
                <p className="mt-2 text-sm font-semibold leading-relaxed text-slate-500">
                  {copy.pointsNote}
                </p>
                <div className="mt-5">
                  <LevelProgress
                    level={stats.level}
                    label={stats.levelLabel}
                    points={stats.points}
                    progress={stats.levelProgress}
                    nextLabel={isOwner ? 'Kemajuan tim' : levelProgressLabel}
                  />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <StreakCounter value={stats.dailyStreak} />
              <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-4">
                <p className="font-display text-2xl font-extrabold text-slate-900">
                  {isOwner ? fNum(stats.activeStaffCount) : `Ke-${stats.rank}`}
                </p>
                <p className="mt-1 text-[11px] font-black uppercase tracking-wider text-slate-500">
                  {copy.secondaryLabel}
                </p>
              </div>
            </div>
          </div>
        </section>

        <section className="kaffe-card-grid grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard
            label="Poin"
            value={fNum(stats.points)}
            sub={copy.pointsSub}
          />
          <StatCard
            label="Transaksi minggu ini"
            value={fNum(stats.weeklyTransactions)}
            sub="Tidak termasuk void"
          />
          <StatCard
            label="Penjualan minggu ini"
            value={fRp(stats.weeklyRevenue)}
            sub={copy.revenueSub}
          />
          <StatCard
            label="Badge diraih"
            value={`${unlockedBadges}/${stats.badges.length}`}
            sub="Dari semua badge"
          />
        </section>

        <section className="kaffe-panel rounded-2xl p-5 md:p-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <h3 className="font-display text-xl font-extrabold text-slate-900">Ringkasan misi</h3>
              <p className="mt-1 text-sm font-semibold leading-relaxed text-slate-500">
                {mergedChallengeProgress.filter((item) => item.is_completed).length}/{activeChallenges.filter((item) => item.is_active).length} misi selesai · +{fNum(challengeRewardPoints)} poin hadiah
              </p>
            </div>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent('kaffepos-open-tab', { detail: { tab: 'challenges' } }))}
              className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-xl border border-orange-100 bg-orange-50 px-4 text-xs font-black uppercase tracking-wider text-orange-700 transition-[background-color,transform] motion-reduce:transition-none hover:bg-orange-100 active:scale-95"
            >
              Buka misi
              <ChevronRight size={16} />
            </button>
          </div>
        </section>

        <section className="grid gap-5 xl:grid-cols-[1.2fr_0.8fr]">
          <div className="kaffe-panel rounded-2xl p-5 md:p-6">
            <div className="mb-5 flex items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-xl font-extrabold text-slate-900">
                  {copy.badgeTitle}
                </h3>
              </div>
              <span className="rounded-full border border-slate-100 bg-slate-50 px-3 py-1 text-[11px] font-black uppercase tracking-wider text-slate-500">
                {unlockedBadges} diraih
              </span>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {stats.badges.map((badge) => (
                <BadgeCard key={badge.code} badge={badge} />
              ))}
            </div>
          </div>

          <div className="kaffe-panel rounded-2xl p-5 md:p-6">
            <div className="mb-5 flex items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-xl font-extrabold text-slate-900">
                  {copy.leaderboardTitle}
                </h3>
              </div>
              <span className="rounded-full border border-orange-100 bg-orange-50 px-3 py-1 text-[11px] font-black uppercase tracking-wider text-orange-700">
                {isOwner ? `${stats.activeStaffCount} staf` : `Ke-${stats.rank}`}
              </span>
            </div>
            <div className="space-y-3">
              <LeaderboardList entries={visibleLeaderboard} isOwner={isOwner} staffName={stats.staffName} />
            </div>
          </div>
        </section>

        <section className="kaffe-panel rounded-2xl p-5 md:p-6">
          <div className="mb-5 flex items-center justify-between gap-3">
            <div>
              <h3 className="font-display text-xl font-extrabold text-slate-900">Misi hari ini</h3>
            </div>
          </div>
          <div className="grid gap-3 lg:grid-cols-2">
            {stats.challenges.map((challenge) => (
              <ChallengeRow key={challenge.code} challenge={challenge} />
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
