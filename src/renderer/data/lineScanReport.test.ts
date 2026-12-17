import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildLineScanReport, type LineAssignment } from './lineScanReport';
import type { ProductionLineScanHistoryItem } from '../../shared/productionLines';

test('selected-line report includes current employees and moves in both directions, escaping names', () => {
  const date = '2026-12-16';
  const assignments: LineAssignment[] = [
    { date, employeeId: 'A', employeeName: '<Cherry & Co>', department: 'production', lineId: 11, assignedAt: `${date}T08:00:00` },
    { date, employeeId: 'B', employeeName: 'Kiwi Only', department: 'warehouse', lineId: 12, assignedAt: `${date}T08:00:00` },
  ];
  const history: ProductionLineScanHistoryItem[] = [
    { date, employeeId: 'A', employeeName: '<Cherry & Co>', department: 'production', action: 'moved', fromLineId: 12, toLineId: 11, scannedAt: `${date}T08:00:00` },
    { date, employeeId: 'B', employeeName: 'Moved Out', department: 'warehouse', action: 'moved', fromLineId: 11, toLineId: 12, scannedAt: `${date}T09:00:00` },
    { date, employeeId: 'C', employeeName: 'Other Line', department: 'qc', action: 'assigned', fromLineId: null, toLineId: 12, scannedAt: `${date}T10:00:00` },
    { date, employeeId: 'D', employeeName: 'Scanned Out', department: 'qc', action: 'scanned_out', fromLineId: 11, toLineId: null, scannedAt: '2026-12-17T01:00:00' },
  ];
  const html = buildLineScanReport(date, 11, assignments, history);
  assert.match(html, /Line Scan - Cherry Line - 2026-12-16/);
  assert.match(html, /Current employees \(1\)/);
  assert.match(html, /Scan events \(3\)/);
  assert.match(html, /Scan out \/ end/);
  assert.match(html, /&lt;Cherry &amp; Co&gt;/);
  assert.match(html, /Moved Out/);
  assert.doesNotMatch(html, /Kiwi Only|Other Line|<Cherry & Co>/);
});
