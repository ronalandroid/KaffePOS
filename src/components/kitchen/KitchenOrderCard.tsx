import { memo } from 'react';
import { CheckCircle2, Check } from 'lucide-react';
import type { KitchenOrder, KitchenOrderStatus, KitchenStation } from '@/types';
import { KitchenElapsedBadge, KitchenOrderItemList } from './KitchenOrderParts';

function minutesSince(value: string) {
  const diff = Math.max(0, Date.now() - new Date(value).getTime());
  return Math.floor(diff / 60_000);
}

const STATUS_LABEL: Record<string, string> = { pending: 'Antrean baru', preparing: 'Diproses', ready: 'Siap saji', served: 'Selesai' };

function nextAction(status: KitchenOrderStatus) {
  if (status === 'pending') return { label: 'Mulai proses', done: 'diproses', next: 'preparing' as KitchenOrderStatus, icon: null, color: 'bg-slate-900' };
  if (status === 'preparing') return { label: 'Tandai siap', done: 'siap', next: 'ready' as KitchenOrderStatus, icon: CheckCircle2, color: 'bg-orange-700' };
  if (status === 'ready') return { label: 'Selesai diantar', done: 'selesai diantar', next: 'served' as KitchenOrderStatus, icon: Check, color: 'bg-emerald-700' };
  return null;
}

const STATUS_TONE = {
  pending: { card: 'border-amber-200 bg-amber-50/20', number: 'bg-amber-500', chip: 'bg-amber-100 text-amber-700' },
  preparing: { card: 'border-sky-200 bg-sky-50/20', number: 'bg-sky-500', chip: 'bg-sky-100 text-sky-700' },
  done: { card: 'border-emerald-200 bg-emerald-50/20', number: 'bg-emerald-500', chip: 'bg-emerald-100 text-emerald-700' },
};

function statusTone(status: KitchenOrderStatus) {
  if (status === 'pending') return STATUS_TONE.pending;
  if (status === 'preparing') return STATUS_TONE.preparing;
  return STATUS_TONE.done;
}

interface KitchenOrderCardProps {
  order: KitchenOrder;
  station: KitchenStation | 'all';
  busy: boolean;
  onAdvance: (order: KitchenOrder) => void;
}

export const KitchenOrderCard = memo(function KitchenOrderCard({
  order,
  station,
  busy,
  onAdvance,
}: KitchenOrderCardProps) {
  const action = nextAction(order.overall_status);
  const ActionIcon = action?.icon;
  const minutes = minutesSince(order.created_at);
  const tone = statusTone(order.overall_status);

  return (
    <article className={`kaffe-action-card group flex flex-col overflow-hidden rounded-[28px] border bg-white shadow-soft transition-[background-color,border-color,box-shadow] duration-300 hover:shadow-premium ${tone.card}`}>
      <div className="p-5 pb-4">
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="flex items-center gap-3">
            <div className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-[20px] text-2xl font-extrabold text-white shadow-premium font-display ${tone.number}`}>
              {order.order_number}
            </div>
            <div className="min-w-0">
              <p className="text-[13px] font-bold text-slate-600 truncate">
                {order.table_number || order.customer_name || 'Tanpa meja'}
              </p>
              <span className={`rounded-lg px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider ${tone.chip}`}>
                {STATUS_LABEL[order.overall_status] ?? order.overall_status}
              </span>
            </div>
          </div>
          <div className="flex flex-col items-end">
            <KitchenElapsedBadge minutes={minutes} />
          </div>
        </div>
      </div>

      <KitchenOrderItemList items={order.items} station={station} />

      {action && (
        <div className="p-5 pt-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => onAdvance(order)}
            className={`relative w-full h-12 flex items-center justify-center gap-3 rounded-[20px] text-[13px] font-bold text-white transition-[background-color,opacity,transform] motion-reduce:transition-none active:scale-[0.97] disabled:opacity-50 overflow-hidden shadow-premium ${action.color} ${action.color === 'bg-orange-500' ? 'bg-[#FF6A00] hover:bg-[#ef934b]' : ''}`}
          >
            {busy ? (
              <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <>
                {ActionIcon ? <ActionIcon size={20} aria-hidden="true" /> : null}
                <span>{action.label}</span>
              </>
            )}
          </button>
        </div>
      )}
    </article>
  );
});
