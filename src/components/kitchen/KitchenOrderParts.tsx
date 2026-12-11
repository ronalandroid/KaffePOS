import { AlarmClock, AlertCircle, Clock3 } from 'lucide-react';
import type { KitchenOrder, KitchenStation } from '@/types';

const STATION_LABEL: Record<string, string> = { kitchen: 'Dapur', bar: 'Bar', dessert: 'Dessert', other: 'Lainnya' };

function elapsedLabel(minutes: number) {
  if (minutes === 0) return 'Baru saja';
  if (minutes > 15) return `Terlambat ${minutes} mnt`;
  return `${minutes} mnt`;
}

export function KitchenElapsedBadge({ minutes }: { minutes: number }) {
  const late = minutes > 15;
  return (
    <div className="flex items-center gap-1.5 text-slate-500 bg-slate-50 px-3 py-1.5 rounded-xl border border-slate-100">
      {late ? <AlarmClock size={16} className="text-rose-700" aria-hidden="true" /> : <Clock3 size={16} aria-hidden="true" />}
      <span className={`text-[12px] font-bold ${late ? 'text-rose-700' : ''}`}>
        {elapsedLabel(minutes)}
      </span>
    </div>
  );
}

export function KitchenOrderItemList({
  items,
  station,
}: {
  items: KitchenOrder['items'];
  station: KitchenStation | 'all';
}) {
  return (
    <div className="flex-1 divide-y divide-slate-50">
      {items
        .filter((item) => station === 'all' || item.station === station)
        .map((item) => (
          <div key={item.id} className="p-5 flex gap-4">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[18px] bg-slate-900 text-lg font-extrabold text-white shadow-soft font-display">
              {item.qty}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[15px] font-bold text-slate-800 leading-tight mb-1 truncate">
                {item.item_name}
              </p>
              <p className="text-[11px] font-bold text-slate-400 uppercase tracking-widest">
                {STATION_LABEL[item.station] ?? item.station}
              </p>
              {item.note && (
                <div className="mt-3 flex gap-2 rounded-2xl bg-amber-50/80 border border-amber-100 p-3">
                  <AlertCircle size={16} className="shrink-0 text-amber-500 mt-0.5" />
                  <p className="text-[11px] font-bold text-amber-800 leading-snug">
                    {item.note}
                  </p>
                </div>
              )}
            </div>
          </div>
        ))}
    </div>
  );
}
