import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import express from 'express';
import { once } from 'node:events';
import { DockRequestService, sqliteDockRequestStorage, createDockRequestRouter } from './dockRequests';
import { DatabaseService } from './database';

async function run() {
  const database = new Database(':memory:');
  try {
    database.exec(`
      CREATE TABLE appointments (
        id INTEGER PRIMARY KEY AUTOINCREMENT, appointmentDate TEXT NOT NULL, appointmentTime TEXT NOT NULL,
        company TEXT NOT NULL, contactName TEXT NOT NULL, contactPhone TEXT NOT NULL, pickupNumber TEXT,
        pickupNumber2 TEXT, pickupNumber3 TEXT, customer TEXT, carrier TEXT, type TEXT NOT NULL, doorId INTEGER,
        pallets INTEGER, commodity TEXT, notes TEXT, confirmationNumber TEXT, status TEXT NOT NULL,
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE TABLE dock_doors (doorId INTEGER PRIMARY KEY, status TEXT, currentCheckinId INTEGER);
      INSERT INTO dock_doors VALUES (4, 'Open', NULL);
      CREATE TABLE dock_checkins (id INTEGER PRIMARY KEY);
      CREATE TABLE dock_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT, door_id INTEGER NOT NULL, container_number TEXT NOT NULL,
        delivery_time TEXT NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL,
        created_at TEXT NOT NULL, initial_message TEXT NOT NULL, approved_by TEXT, approved_at TEXT
      );
    `);
    const appointmentService = Object.create(DatabaseService.prototype) as DatabaseService;
    Object.assign(appointmentService, { db: database });
    const service = new DockRequestService(sqliteDockRequestStorage(database, input => appointmentService.createAppointment(input)));
    const contact = { company: 'Test Carrier', contactName: 'Test Contact', contactPhone: '555-0100' };
    const first = await service.create(4, 'TEST123', '2026-12-01T14:00', 'Can we deliver?', 'Dispatch');
    const second = await service.create(4, 'TEST456', '2026-12-01T15:00', 'Another load', 'Dispatch', 'Outbound');
    assert.equal((await service.list()).length, 2);
    assert.equal((await service.list()).find(item => item.id === first)?.messages[0].text, 'Can we deliver?');
    assert.equal(await service.message(first, 'Yes, checking.', 'Shipping'), true);
    const appointment = await service.approve(first, 'Shipping', contact);
    assert.ok(appointment);
    assert.equal(await service.approve(first, 'Other', contact), null);
    let request = (await service.list()).find(item => item.id === first);
    assert.equal(request?.approvedBy, 'Shipping');
    assert.equal(request?.type, 'Inbound');
    assert.equal(request?.appointmentId, appointment.id);
    assert.equal(request?.appointmentConfirmation, appointment.confirmationNumber);
    const row = database.prepare('SELECT * FROM appointments WHERE id = ?').get(appointment.id);
    assert.ok(row);
    assert.deepEqual(appointmentService.getAppointments({ startDate: '2026-12-01', endDate: '2026-12-01' }), [row]);
    const saved = row as Record<string, unknown>;
    assert.equal(saved.appointmentDate, '2026-12-01');
    assert.equal(saved.appointmentTime, '14:00');
    assert.equal(saved.doorId, 4);
    assert.equal(saved.pickupNumber, 'TEST123');
    assert.equal(saved.company, contact.company);
    assert.equal(saved.type, 'Inbound');
    assert.equal(saved.status, 'Scheduled');
    assert.match(appointment.confirmationNumber, /^APPT-20261201-\d{6}$/);
    assert.deepEqual(request?.messages.map(message => message.senderName), ['Dispatch', 'Shipping']);
    assert.equal(await service.close(second), false);
    assert.equal(await service.close(first), true);
    assert.equal(await service.message(first, 'Too late', 'Dispatch'), false);
    request = (await service.list()).find(item => item.id === first);
    assert.equal(request?.status, 'closed');
    assert.equal((await service.list()).find(item => item.id === second)?.status, 'pending');
    assert.equal(await service.approve(999, 'Shipping', contact), null);

    database.exec(`CREATE TRIGGER reject_test_appointment BEFORE INSERT ON appointments
      BEGIN SELECT RAISE(ABORT, 'Test appointment failure'); END;`);
    await assert.rejects(service.approve(second, 'Shipping', contact), /Test appointment failure/);
    const failed = (await service.list()).find(item => item.id === second);
    assert.equal(failed?.status, 'pending');
    assert.equal(failed?.appointmentId, null);
    database.exec('DROP TRIGGER reject_test_appointment');

    database.exec(`CREATE TRIGGER reject_request_link BEFORE UPDATE ON dock_requests
      WHEN NEW.status = 'approved' BEGIN SELECT RAISE(ABORT, 'Test link failure'); END;`);
    await assert.rejects(service.approve(second, 'Shipping', contact), /Test link failure/);
    assert.equal(appointmentService.getAppointments().length, 1, 'appointment must roll back if linking fails');
    database.exec('DROP TRIGGER reject_request_link');

    const approvals = await Promise.all([service.approve(second, 'Shipping', contact), service.approve(second, 'Other', contact)]);
    assert.equal(approvals.filter(Boolean).length, 1);
    assert.equal(appointmentService.getAppointments().length, 2, 'double approval must not create duplicates');
    const outbound = appointmentService.getAppointments({ type: 'Outbound' }) as Record<string, unknown>[];
    assert.equal(outbound.length, 1);
    assert.equal(outbound[0].pickupNumber, 'TEST456');
    assert.equal(outbound[0].appointmentTime, '15:00');
    assert.deepEqual(database.prepare('SELECT * FROM dock_doors').all(), [{ doorId: 4, status: 'Open', currentCheckinId: null }]);
    assert.equal(database.prepare('SELECT * FROM dock_checkins').all().length, 0);

    const app = express();
    app.use(express.json());
    const events: number[] = [];
    app.use('/api/dock-requests', createDockRequestRouter(service, async header => header === 'Bearer test' ? { name: 'Shipping' } : null,
      created => { events.push(created.id); }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const url = `http://127.0.0.1:${address.port}/api/dock-requests`;
      const createBody = { doorId: 4, containerNumber: 'TEST789', deliveryTime: '2026-12-02T11:00', message: 'Please schedule', type: 'Outbound' };
      const create = (type: string) => fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
        body: JSON.stringify({ ...createBody, type }),
      });
      assert.equal((await create('Other')).status, 400);
      assert.equal((await create('Outbound')).status, 201);
      const third = (await service.list())[0].id;
      assert.equal((await service.list())[0].type, 'Outbound');
      const post = (body: object, authenticated = true) => fetch(`${url}/${third}/approve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(authenticated ? { Authorization: 'Bearer test' } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal((await post(contact, false)).status, 401);
      assert.equal((await post({})).status, 400);
      assert.equal((await post({ ...contact, company: ' ' })).status, 400);
      const response = await post(contact);
      assert.equal(response.status, 200);
      const approved = (await service.list()).find(item => item.id === third);
      assert.ok(approved?.appointmentId);
      assert.deepEqual(await response.json(), {
        success: true,
        appointment: database.prepare('SELECT * FROM appointments WHERE id = ?').get(approved.appointmentId),
      });
      assert.deepEqual(events, [approved.appointmentId]);
      assert.equal((await post(contact)).status, 409);
      assert.equal(events.length, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    console.log('PASS: approval creates one linked appointment, rollback, migration, replies, HTTP validation, and no driver/door changes');
  } finally {
    database.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
