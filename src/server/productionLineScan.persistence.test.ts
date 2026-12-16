import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { DatabaseService } from './database';
import { productionLineName } from '../shared/productionLines';

test('Cherry and Kiwi assignments and moves are retained in line scan history', () => {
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
    `);
    const service = Object.create(DatabaseService.prototype) as DatabaseService;
    Object.assign(service, { db });
    const assignment = { date: '2026-12-16', employeeId: 'TEST1', employeeName: 'Test Employee', scanCode: 'TEST1' };
    service.assignProductionEmployeeToLine({ ...assignment, lineId: 11 });
    assert.equal(service.getProductionLineAssignments(assignment.date)[0].lineId, 11);
    service.assignProductionEmployeeToLine({ ...assignment, lineId: 12 });
    assert.equal(service.getProductionLineAssignments(assignment.date)[0].lineId, 12);
    const history = service.getProductionLineScanHistory(assignment.date);
    assert.deepEqual(history.map(event => [event.action, productionLineName(event.fromLineId), productionLineName(event.toLineId)]), [
      ['moved', 'Cherry Line', 'Kiwi Line'],
      ['assigned', 'Unassigned', 'Cherry Line'],
    ]);
    const insert = db.prepare(`INSERT INTO production_line_scan_history
      (date, employeeId, employeeName, action, toLineId, scannedAt) VALUES (?, ?, ?, 'assigned', ?, ?)`);
    const addEvents = db.transaction(() => {
      for (let i = 0; i < 505; i++) insert.run(assignment.date, `E${i}`, 'Test', 1, '2099-01-01T12:00:00');
    });
    addEvents();
    assert.equal(service.getProductionLineScanHistory(assignment.date).length, 500);
    const cherryHistory = service.getProductionLineScanHistory(assignment.date, 11);
    assert.deepEqual(cherryHistory.map(event => event.action), ['moved', 'assigned']);
    assert.equal(service.getProductionLineScanHistory(assignment.date, 1).length, 505);
  } finally {
    db.close();
  }
});
