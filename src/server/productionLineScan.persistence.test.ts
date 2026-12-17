import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { DatabaseService, migrateProductionLineScanDepartments } from './database';
import { productionLineName } from '../shared/productionLines';

test('legacy assignments and history migrate to the production department without losing data', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE production_line_assignments (
        id INTEGER PRIMARY KEY, date TEXT NOT NULL, employeeId TEXT NOT NULL,
        employeeName TEXT NOT NULL, lineId INTEGER NOT NULL, assignedAt TEXT NOT NULL,
        UNIQUE(date, employeeId)
      );
      CREATE TABLE production_line_scan_history (
        id INTEGER PRIMARY KEY, date TEXT NOT NULL, employeeId TEXT NOT NULL,
        employeeName TEXT NOT NULL, action TEXT NOT NULL, fromLineId INTEGER,
        toLineId INTEGER, scanCode TEXT, scannedAt TEXT NOT NULL
      );
      INSERT INTO production_line_assignments VALUES (1, '2026-12-16', 'A', 'Original', 1, '2026-12-16T08:00:00');
      INSERT INTO production_line_scan_history VALUES (1, '2026-12-16', 'A', 'Original', 'assigned', NULL, 1, 'A', '2026-12-16T08:00:00');
    `);
    migrateProductionLineScanDepartments(db);
    migrateProductionLineScanDepartments(db);
    assert.deepEqual(db.prepare('SELECT employeeName, department FROM production_line_assignments').get(), { employeeName: 'Original', department: 'production' });
    assert.deepEqual(db.prepare('SELECT employeeName, department FROM production_line_scan_history').get(), { employeeName: 'Original', department: 'production' });
    db.prepare("INSERT INTO production_line_assignments (date, employeeId, employeeName, department, lineId, assignedAt) VALUES (?, ?, ?, ?, ?, ?)").run('2026-12-16', 'A', 'Other', 'warehouse', 2, '2026-12-16T08:00:00');
    assert.deepEqual(db.prepare('SELECT count(*) AS count FROM production_line_assignments').get(), { count: 2 });
  } finally {
    db.close();
  }
});

test('Cherry and Kiwi assignments and moves are retained in line scan history', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE production_line_assignments (
        id INTEGER PRIMARY KEY, date TEXT NOT NULL, employeeId TEXT NOT NULL,
        employeeName TEXT NOT NULL, department TEXT NOT NULL DEFAULT 'production',
        lineId INTEGER NOT NULL, assignedAt TEXT NOT NULL,
        UNIQUE(date, department, employeeId)
      );
      CREATE TABLE production_line_scan_history (
        id INTEGER PRIMARY KEY, date TEXT NOT NULL, employeeId TEXT NOT NULL,
        employeeName TEXT NOT NULL, department TEXT NOT NULL DEFAULT 'production', action TEXT NOT NULL, fromLineId INTEGER,
        toLineId INTEGER, scanCode TEXT, scannedAt TEXT NOT NULL
      );
    `);
    const service = Object.create(DatabaseService.prototype) as DatabaseService;
    Object.assign(service, { db });
    const assignment = { date: '2026-12-16', employeeId: 'TEST1', employeeName: 'Test Employee', department: 'production', scanCode: 'TEST1' };
    service.assignProductionEmployeeToLine({ ...assignment, lineId: 11, expectedLineId: null });
    assert.equal(service.getProductionLineAssignments(assignment.date)[0].lineId, 11);
    assert.equal(service.assignProductionEmployeeToLine({ ...assignment, lineId: 12, expectedLineId: null }), null);
    service.assignProductionEmployeeToLine({ ...assignment, lineId: 12, expectedLineId: 11 });
    assert.equal(service.getProductionLineAssignments(assignment.date)[0].lineId, 12);
    const history = service.getProductionLineScanHistory(assignment.date);
    assert.deepEqual(history.map(event => [event.action, productionLineName(event.fromLineId), productionLineName(event.toLineId)]), [
      ['moved', 'Cherry Line', 'Kiwi Line'],
      ['assigned', 'Unassigned', 'Cherry Line'],
    ]);
    service.assignProductionEmployeeToLine({ ...assignment, department: 'warehouse', employeeName: 'Other Employee', lineId: 11, expectedLineId: null });
    assert.equal(service.getProductionLineAssignments(assignment.date).length, 2);
    assert.equal(service.removeProductionLineAssignment(assignment.date, assignment.employeeId, 'warehouse', 12, 'TEST1'), false);
    assert.equal(service.getProductionLineAssignments(assignment.date).length, 2);
    assert.equal(service.removeProductionLineAssignment(assignment.date, assignment.employeeId, 'warehouse', 11, 'TEST1'), true);
    const remaining = service.getProductionLineAssignments(assignment.date);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].department, 'production');
    const scanOut = service.getProductionLineScanHistory(assignment.date, 11).find(event => event.action === 'scanned_out');
    assert.equal(scanOut.employeeName, 'Other Employee');
    assert.equal(scanOut.department, 'warehouse');
    assert.equal(scanOut.scanCode, 'TEST1');
    assert.ok(scanOut.scannedAt);
    const insert = db.prepare(`INSERT INTO production_line_scan_history
      (date, employeeId, employeeName, action, toLineId, scannedAt) VALUES (?, ?, ?, 'assigned', ?, ?)`);
    const addEvents = db.transaction(() => {
      for (let i = 0; i < 505; i++) insert.run(assignment.date, `E${i}`, 'Test', 1, '2099-01-01T12:00:00');
    });
    addEvents();
    assert.equal(service.getProductionLineScanHistory(assignment.date).length, 509);
    const cherryHistory = service.getProductionLineScanHistory(assignment.date, 11);
    assert.deepEqual(cherryHistory.map(event => event.action), ['scanned_out', 'assigned', 'moved', 'assigned']);
    assert.equal(service.getProductionLineScanHistory(assignment.date, 1).length, 505);
  } finally {
    db.close();
  }
});
