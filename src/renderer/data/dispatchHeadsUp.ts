import { carrierTypeLabel, type CarrierType } from '../../shared/containerForecast';

export interface DispatchForecastRecord {
  id: number;
  vessel: string;
  containerNumber: string;
  vesselEta?: string | null;
  releaseStatus: string;
  deliveryEta?: string | null;
  dropOffLocation: string;
  portAppointmentNumber?: string | null;
  driverLoad?: string | null;
  emptyReturnDate?: string | null;
  emptyLastFreeDay?: string | null;
  fullPickupLastFreeDay?: string | null;
  dispatchStatus?: string | null;
  steamshipLine?: string | null;
  customer?: string | null;
  commodity?: string | null;
  carrier?: string | null;
  carrierType?: CarrierType | null;
  pickupNumber?: string | null;
}

export const DISPATCH_SORT_FIELDS = {
  deliveryEta: 'Delivery ETA',
  containerNumber: 'Container',
  vessel: 'Vessel',
  customer: 'Customer',
  commodity: 'Commodity',
  dropOffLocation: 'Drop-off location',
  carrierType: 'Carrier type',
  carrier: 'Carrier name',
  driverLoad: 'Driver / load',
  pickupNumber: 'Pickup number',
  fullPickupLastFreeDay: 'Full pickup LFD',
  emptyLastFreeDay: 'Empty return LFD',
  releaseStatus: 'Release status',
  dispatchStatus: 'Dispatch status',
} as const;
export type DispatchSortKey = keyof typeof DISPATCH_SORT_FIELDS;
export type DispatchSortDirection = 'asc' | 'desc';

export function isDispatchSortKey(value: string): value is DispatchSortKey {
  return Object.prototype.hasOwnProperty.call(DISPATCH_SORT_FIELDS, value);
}

export function sortDispatchSchedule<T extends DispatchForecastRecord>(records: T[], key: DispatchSortKey, direction: DispatchSortDirection): T[] {
  const value = (record: T): string => {
    if (key === 'emptyLastFreeDay') return record.emptyLastFreeDay || record.emptyReturnDate || '';
    if (key === 'carrierType') return carrierTypeLabel(record.carrierType);
    if (key === 'dispatchStatus') return record.dispatchStatus || 'Pending';
    return record[key] || '';
  };
  return [...records].sort((first, second) => {
    const left = value(first).trim();
    const right = value(second).trim();
    if (!left && right) return 1;
    if (left && !right) return -1;
    const compared = left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
    return (direction === 'asc' ? compared : -compared) || first.id - second.id;
  });
}

const startOfLocalDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
const parseDate = (value?: string | null): number | null => {
  if (!value) return null;
  const normalized = value.slice(0, 10);
  const parsed = new Date(`${normalized}T00:00:00`).getTime();
  return Number.isNaN(parsed) ? null : parsed;
};

export function getDispatchHeadsUp(records: DispatchForecastRecord[], horizonDays: number, now = new Date()) {
  const today = startOfLocalDay(now);
  const horizon = today + horizonDays * 86400000;
  const deliveryLimit = now.getTime() + 48 * 60 * 60 * 1000;
  const emptyLimit = today + 7 * 86400000;
  const unreleased = (record: DispatchForecastRecord) => ['pending', 'on hold'].includes(String(record.releaseStatus || '').trim().toLowerCase());
  const active = records.filter((record) => String(record.dispatchStatus || '').toLowerCase() !== 'done');

  const incoming = active.filter((record) => {
    const eta = parseDate(record.vesselEta);
    return eta !== null && eta >= today && eta <= horizon;
  });
  const releasesNeeded = active.filter(unreleased);
  const released = active.filter((record) => String(record.releaseStatus || '').trim().toLowerCase() === 'released');
  const pendingPickup = released.filter((record) => String(record.dispatchStatus || '').toLowerCase() !== 'dispatched');
  const deliveriesSoon = active.filter((record) => {
    if (!record.deliveryEta) return false;
    const deliveryTime = new Date(record.deliveryEta).getTime();
    return Number.isFinite(deliveryTime) && deliveryTime >= now.getTime() && deliveryTime <= deliveryLimit;
  });
  const emptyReturnsSoon = active.filter((record) => {
    const emptyDate = parseDate(record.emptyLastFreeDay || record.emptyReturnDate);
    return emptyDate !== null && emptyDate >= today && emptyDate <= emptyLimit;
  });
  const fullPickupsSoon = active.filter((record) => {
    const lastFreeDay = parseDate(record.fullPickupLastFreeDay);
    return lastFreeDay !== null && lastFreeDay >= today && lastFreeDay <= emptyLimit;
  });

  const attentionRecords = active.filter((record) =>
    incoming.includes(record) || unreleased(record) || deliveriesSoon.includes(record) || emptyReturnsSoon.includes(record) || fullPickupsSoon.includes(record),
  ).sort((left, right) => {
    const leftDelivery = left.deliveryEta ? new Date(left.deliveryEta).getTime() : Number.POSITIVE_INFINITY;
    const rightDelivery = right.deliveryEta ? new Date(right.deliveryEta).getTime() : Number.POSITIVE_INFINITY;
    if (leftDelivery !== rightDelivery) return leftDelivery - rightDelivery;
    return (parseDate(left.vesselEta) ?? Number.POSITIVE_INFINITY) - (parseDate(right.vesselEta) ?? Number.POSITIVE_INFINITY);
  });

  return { incoming, releasesNeeded, released, pendingPickup, deliveriesSoon, emptyReturnsSoon, fullPickupsSoon, attentionRecords };
}

export function getDispatchDailySchedule(records: DispatchForecastRecord[], date: string): DispatchForecastRecord[] {
  return records.filter((record) => record.deliveryEta?.slice(0, 10) === date)
    .sort((first, second) => String(first.deliveryEta).localeCompare(String(second.deliveryEta)));
}

export function getDispatchDailyBreakout(records: DispatchForecastRecord[], date: string) {
  const selectedDay = parseDate(date);
  const active = records.filter(record => String(record.dispatchStatus || '').trim().toLowerCase() !== 'done');
  const matches = (value: string | null | undefined, overdue: boolean) => {
    const day = parseDate(value);
    return selectedDay !== null && day !== null && (overdue ? day < selectedDay : day === selectedDay);
  };
  return {
    loadsDue: active.filter(record => matches(record.fullPickupLastFreeDay, false)),
    emptiesDue: active.filter(record => matches(record.emptyLastFreeDay || record.emptyReturnDate, false)),
    loadsOverdue: active.filter(record => matches(record.fullPickupLastFreeDay, true)),
    emptiesOverdue: active.filter(record => matches(record.emptyLastFreeDay || record.emptyReturnDate, true)),
  };
}

export function getDispatchAttentionReasons(record: DispatchForecastRecord, metrics: ReturnType<typeof getDispatchHeadsUp>): string[] {
  const reasons: string[] = [];
  if (metrics.incoming.includes(record)) reasons.push('Vessel arriving');
  if (metrics.releasesNeeded.includes(record)) reasons.push(`Release ${record.releaseStatus}`);
  if (metrics.deliveriesSoon.includes(record)) reasons.push('Delivery within 48h');
  if (metrics.emptyReturnsSoon.includes(record)) reasons.push('Empty return due');
  if (metrics.fullPickupsSoon.includes(record)) reasons.push('Full load last free day');
  return reasons;
}

export function formatDispatchDate(value?: string | null): string {
  if (!value) return '—';
  const parsed = new Date(value.length <= 10 ? `${value}T12:00:00` : value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString([], {
    month: 'short', day: 'numeric', ...(value.length > 10 ? { hour: 'numeric', minute: '2-digit' } : {}),
  });
}
