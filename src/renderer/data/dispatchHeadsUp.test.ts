import { strict as assert } from 'node:assert';
import { getDispatchAttentionReasons, getDispatchDailyBreakout, getDispatchDailySchedule, getDispatchHeadsUp, sortDispatchSchedule, type DispatchForecastRecord } from './dispatchHeadsUp';
import { parseContainerNumbers } from '../../shared/containerForecast';

const now = new Date('2026-11-02T12:00:00');
const records: DispatchForecastRecord[] = [
  { id: 1, vessel: 'MAERSK ONE', containerNumber: 'CONT1', vesselEta: '2026-11-04', releaseStatus: 'Pending', deliveryEta: '2026-11-03T10:00:00', dropOffLocation: 'Vineland', emptyReturnDate: '2026-11-08', fullPickupLastFreeDay: '2026-11-06' },
  { id: 2, vessel: 'POLAR TWO', containerNumber: 'CONT2', vesselEta: '2026-11-20', releaseStatus: 'Released', deliveryEta: '2026-11-10T10:00:00', dropOffLocation: 'Outside Yard' },
  { id: 3, vessel: 'MAERSK ONE', containerNumber: 'CONT3', vesselEta: '2026-11-10', releaseStatus: 'On Hold', dropOffLocation: 'Vineland' },
  { id: 4, vessel: 'OLD VESSEL', containerNumber: 'CONT4', vesselEta: '2026-10-25', releaseStatus: 'Released', dropOffLocation: 'Cold Store' },
  { id: 5, vessel: 'POLAR THREE', containerNumber: 'CONT5', releaseStatus: 'Released', dropOffLocation: 'Vineland' },
  { id: 6, vessel: 'POLAR FOUR', containerNumber: 'CONT6', releaseStatus: 'Released', dispatchStatus: 'Dispatched', dropOffLocation: 'Vineland' },
  { id: 7, vessel: 'DONE VESSEL', containerNumber: 'CONT7', vesselEta: '2026-11-04', releaseStatus: 'Released', dispatchStatus: 'Done', dropOffLocation: 'Vineland' },
];

const headsUp = getDispatchHeadsUp(records, 14, now);
assert.equal(headsUp.incoming.length, 2);
assert.equal(headsUp.releasesNeeded.length, 2);
assert.equal(headsUp.deliveriesSoon.length, 1);
assert.equal(headsUp.emptyReturnsSoon.length, 1);
assert.equal(headsUp.released.length, 4);
assert.deepEqual(headsUp.pendingPickup.map((record) => record.id), [2, 4, 5]);
assert.deepEqual(headsUp.fullPickupsSoon.map((record) => record.id), [1]);
assert.equal(headsUp.incoming.some((record) => record.id === 7), false);
assert.equal(headsUp.attentionRecords.length, 2);
assert.deepEqual(getDispatchAttentionReasons(records[0], headsUp), ['Vessel arriving', 'Release Pending', 'Delivery within 48h', 'Empty return due', 'Full load last free day']);
assert.deepEqual(getDispatchHeadsUp(records, 7, now).incoming.map((record) => record.id), [1]);
assert.deepEqual(getDispatchDailySchedule([
  { ...records[0], deliveryEta: '2026-11-02T09:00:00' },
  { ...records[1], deliveryEta: '2026-11-02T08:00:00', dispatchStatus: 'Done' },
  { ...records[2], deliveryEta: '2026-11-03T08:00:00' },
  { ...records[3], deliveryEta: null },
], '2026-11-02').map((record) => record.id), [2, 1]);
console.log('PASS: Dispatch horizon, release, delivery, empty-return counts, and attention reasons');
console.log('PASS: daily container schedule includes all statuses for the selected delivery date and sorts by ETA');

assert.deepEqual(parseContainerNumbers(' cont1,CONT1;\n cont2  CONT3 '), ['CONT1', 'CONT2', 'CONT3']);
assert.equal(parseContainerNumbers(' ,;\n ').length, 0);

const dueRows: DispatchForecastRecord[] = [
  { ...records[0], id: 10, fullPickupLastFreeDay: '2026-11-02', emptyLastFreeDay: '2026-11-03' },
  { ...records[0], id: 11, fullPickupLastFreeDay: '2026-11-01', emptyLastFreeDay: '2026-11-02', emptyReturnDate: '2026-11-01' },
  { ...records[0], id: 12, fullPickupLastFreeDay: null, emptyLastFreeDay: null, emptyReturnDate: '2026-11-01' },
  { ...records[0], id: 13, fullPickupLastFreeDay: '2026-11-02', emptyLastFreeDay: '2026-11-02', dispatchStatus: 'Done' },
  { ...records[0], id: 14, fullPickupLastFreeDay: '2026-11-03', emptyLastFreeDay: null, emptyReturnDate: null },
];
const breakout = getDispatchDailyBreakout(dueRows, '2026-11-02');
assert.deepEqual(breakout.loadsDue.map(row => row.id), [10]);
assert.deepEqual(breakout.emptiesDue.map(row => row.id), [11]);
assert.deepEqual(breakout.loadsOverdue.map(row => row.id), [11]);
assert.deepEqual(breakout.emptiesOverdue.map(row => row.id), [12]);
assert.equal(getDispatchDailyBreakout(dueRows, '2026-11-03').loadsDue[0].id, 14);

const sortable = [
  { ...records[0], id: 20, containerNumber: 'CONT10', customer: 'Zebra', emptyLastFreeDay: null, emptyReturnDate: '2026-11-03' },
  { ...records[0], id: 21, containerNumber: 'CONT2', customer: 'alpha', emptyLastFreeDay: '2026-11-01' },
  { ...records[0], id: 22, containerNumber: 'CONT1', customer: '', emptyLastFreeDay: null, emptyReturnDate: null },
];
assert.deepEqual(sortDispatchSchedule(sortable, 'containerNumber', 'asc').map(row => row.id), [22, 21, 20]);
assert.deepEqual(sortDispatchSchedule(sortable, 'customer', 'desc').map(row => row.id), [20, 21, 22]);
assert.deepEqual(sortDispatchSchedule(sortable, 'customer', 'asc').map(row => row.id), [21, 20, 22]);
assert.deepEqual(sortDispatchSchedule(sortable, 'emptyLastFreeDay', 'asc').map(row => row.id), [21, 20, 22]);
assert.deepEqual(sortable.map(row => row.id), [20, 21, 22], 'sorting must not mutate fetched records');
console.log('PASS: unique-container Qty, daily vs overdue loads/empties, and selectable natural worksheet sorting');
