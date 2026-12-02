import { strict as assert } from 'node:assert';
import { buildTinCatReportHtml, matchesTinCatSearch, sortTinCatScans } from './tinCatReports';

const scans = Array.from({ length: 400 }, (_, index) => ({ id: index + 1, cycleId: index < 200 ? 1 : 2, assetCode: `TC-${index}`, scannedBy: 'Inspector <A>', scannedAt: index < 200 ? '2026-09-10T08:00:00' : '2026-10-10T08:00:00' }));
const html = buildTinCatReportHtml(scans, 'Inspection report', 'September through October', '<script>bad()</script>');
assert.ok(html.includes('TC-399'));
assert.ok(html.includes('400 inspections'));
assert.ok(html.includes('2 cycles'));
assert.ok(html.includes('Inspector &lt;A&gt;'));
assert.ok(!html.includes('<script>'));
assert.ok(matchesTinCatSearch(scans[0], 'tc-0'));
assert.ok(matchesTinCatSearch({ ...scans[0], edits: [{ originalAssetCode: 'OLD', newAssetCode: 'TC-0', reason: 'Correct label', editedBy: 'Manager', editedAt: '2026-11-03' }] }, 'old'));
console.log('PASS: full multi-month reports include all rows, escape HTML and search original barcode audit');

const scanOrder = ['1', '20', '3', '2', '10'];
const unordered = scanOrder.map((assetCode, index) => ({ ...scans[index], assetCode }));
const sorted = sortTinCatScans(unordered);
assert.deepEqual(sorted.map(scan => scan.assetCode), ['1', '2', '3', '10', '20']);
assert.deepEqual(unordered.map(scan => scan.assetCode), scanOrder, 'display sorting must not reorder stored scan data');
assert.equal(sorted[2], unordered[2], 'sorting must retain the original scan, timestamp and audit details');

const prefixed = unordered.map(scan => ({ ...scan, assetCode: `TC-${scan.assetCode}` }));
const afterScan = sortTinCatScans([...prefixed, { ...scans[5], assetCode: 'TC-4' }]);
assert.deepEqual(afterScan.map(scan => scan.assetCode), ['TC-1', 'TC-2', 'TC-3', 'TC-4', 'TC-10', 'TC-20']);
const sortedHtml = buildTinCatReportHtml(afterScan, 'Inspection report', 'Current cycle', 'Inspector');
assert.ok(sortedHtml.indexOf('TC-2</td>') < sortedHtml.indexOf('TC-10</td>'), 'printed records must retain the displayed numerical order');
console.log('PASS: scans stay in numerical order as numbers are added, including prefixed barcodes, without changing original records');