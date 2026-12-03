import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import express from 'express';
import { once } from 'node:events';
import { DockRequestService, sqliteDockRequestStorage, createDockRequestRouter } from './dockRequests';
import { DatabaseService } from './database';
import { isActiveDockRequest } from '../shared/dockRequests';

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
    assert.equal(request?.deniedBy, null);
    assert.equal(request?.deniedAt, null);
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

    const declined = await service.create(4, 'DENIED123', '2026-12-01T16:00', 'Can this door take it?', 'Dispatch');
    assert.equal(await service.deny(declined, 'Shipping'), true);
    const denied = (await service.list()).find(item => item.id === declined);
    assert.equal(denied?.status, 'denied');
    assert.equal(denied?.deniedBy, 'Shipping');
    assert.ok(denied?.deniedAt && Number.isFinite(Date.parse(denied.deniedAt)));
    assert.equal(denied?.appointmentId, null);
    assert.equal(denied?.messages[0].text, 'Can this door take it?');
    assert.deepEqual((await service.list()).filter(isActiveDockRequest).map(item => item.id), [second]);
    assert.equal(await service.message(declined, 'Too late', 'Dispatch'), false);
    assert.equal(await service.approve(declined, 'Shipping', contact), null);
    assert.equal(await service.close(declined), false);
    assert.equal(await service.deny(declined, 'Other'), false);
    assert.equal((await service.list()).find(item => item.id === declined)?.deniedBy, 'Shipping');
    assert.equal(await service.deny(first, 'Shipping'), false, 'closed requests must not be denied');
    assert.equal(await service.deny(second, 'Shipping'), false, 'approved appointments must not be affected');
    assert.equal(await service.deny(999, 'Shipping'), false);
    assert.equal(appointmentService.getAppointments().length, 2, 'denial must not create or remove appointments');
    assert.deepEqual(database.prepare('SELECT * FROM dock_doors').all(), [{ doorId: 4, status: 'Open', currentCheckinId: null }]);
    assert.equal(database.prepare('SELECT * FROM dock_checkins').all().length, 0);

    const failedDenial = await service.create(4, 'DENYFAIL', '2026-12-01T17:00', 'Test save failure', 'Dispatch');
    database.exec(`CREATE TRIGGER reject_test_denial BEFORE UPDATE ON dock_requests
      WHEN NEW.status = 'denied' BEGIN SELECT RAISE(ABORT, 'Test denial failure'); END;`);
    await assert.rejects(service.deny(failedDenial, 'Shipping'), /Test denial failure/);
    const stillPending = (await service.list()).find(item => item.id === failedDenial);
    assert.equal(stillPending?.status, 'pending');
    assert.equal(stillPending?.deniedBy, null);
    assert.equal(stillPending?.deniedAt, null);
    database.exec('DROP TRIGGER reject_test_denial');

    const app = express();
    app.use(express.json());
    const events: number[] = [];
    const updatedEvents: number[] = [];
    app.use('/api/dock-requests', createDockRequestRouter(service, async header => header === 'Bearer test' ? { name: 'Shipping' } : null,
      created => { events.push(created.id); }, updated => { updatedEvents.push(updated.id); }));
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

      const deny = (id: number, authenticated = true) => fetch(`${url}/${id}/deny`, {
        method: 'POST', headers: authenticated ? { Authorization: 'Bearer test' } : {},
      });
      assert.equal((await deny(failedDenial, false)).status, 401);
      assert.equal((await deny(0)).status, 400);
      const deniedResponse = await deny(failedDenial);
      assert.equal(deniedResponse.status, 200);
      assert.deepEqual(await deniedResponse.json(), { success: true, requestId: failedDenial, status: 'denied' });
      assert.equal((await service.list()).find(item => item.id === failedDenial)?.deniedBy, 'Shipping');
      assert.equal((await deny(failedDenial)).status, 409);
      assert.equal((await deny(third)).status, 409);
      assert.equal(appointmentService.getAppointments().length, 3);
      assert.equal(events.length, 1, 'denial must not emit appointment creation events');

      const editId = await service.create(4, 'ORIGINAL', '2026-12-03T08:30', 'Original message', 'Dispatch');
      const snapshot = async () => {
        const item = (await service.list()).find(request => request.id === editId);
        assert.ok(item && (item.status === 'pending' || item.status === 'approved'));
        return { doorId: item.doorId, type: item.type, containerNumber: item.containerNumber,
          deliveryTime: item.deliveryTime, message: item.messages[0].text, status: item.status };
      };
      const edit = (expected: object, changes: object, authenticated = true) => fetch(`${url}/${editId}/edit`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(authenticated ? { Authorization: 'Bearer test' } : {}) },
        body: JSON.stringify({ expected, changes }),
      });
      const initial = await snapshot();
      const pendingChanges = { ...initial, doorId: 5, type: 'Outbound', containerNumber: 'UPDATED',
        deliveryTime: '2026-12-04T09:45', message: 'Updated message' };
      assert.equal((await edit(initial, pendingChanges, false)).status, 401);
      assert.equal((await edit(initial, { ...pendingChanges, doorId: 40 })).status, 400);
      assert.equal((await edit(initial, pendingChanges)).status, 200);
      const pending = await snapshot();
      assert.equal(pending.doorId, 5);
      assert.equal(pending.message, 'Updated message');
      assert.equal((await edit(initial, pendingChanges)).status, 409, 'stale edit must not overwrite');
      const audit = (await service.list()).find(request => request.id === editId)?.messages[1];
      assert.equal(audit?.senderName, 'Shipping');
      assert.match(audit?.text || '', /Original message before edit: Original message/);
      const linked = await service.approve(editId, 'Shipping', contact);
      assert.ok(linked);
      const approvedSnapshot = await snapshot();
      const approvedChanges = { ...approvedSnapshot, doorId: 6, type: 'Inbound', containerNumber: 'FINAL',
        deliveryTime: '2026-12-05T10:15', message: 'Final message' };
      assert.equal((await edit(pending, approvedChanges)).status, 409, 'approval during editing must conflict');
      database.prepare('UPDATE appointments SET status = ? WHERE id = ?').run('Checked In', linked.id);
      assert.equal((await edit(approvedSnapshot, approvedChanges)).status, 200);
      const updatedAppointment = database.prepare('SELECT * FROM appointments WHERE id = ?').get(linked.id) as Record<string, unknown>;
      assert.equal(updatedAppointment.appointmentDate, '2026-12-05');
      assert.equal(updatedAppointment.appointmentTime, '10:15');
      assert.equal(updatedAppointment.doorId, 6);
      assert.equal(updatedAppointment.type, 'Inbound');
      assert.equal(updatedAppointment.pickupNumber, 'FINAL');
      assert.equal(updatedAppointment.notes, `Dispatch dock request #${editId}. Container: FINAL\nFinal message`);
      assert.equal(updatedAppointment.status, 'Checked In');
      assert.deepEqual(updatedEvents, [linked.id]);
      assert.deepEqual(database.prepare('SELECT * FROM dock_doors').all(), [{ doorId: 4, status: 'Open', currentCheckinId: null }]);
      assert.equal(database.prepare('SELECT * FROM dock_checkins').all().length, 0);
      const finalSnapshot = await snapshot();
      database.prepare('UPDATE appointments SET doorId = ? WHERE id = ?').run(7, linked.id);
      assert.equal((await edit(finalSnapshot, { ...finalSnapshot, message: 'Should not save' })).status, 409);
      assert.deepEqual(await snapshot(), finalSnapshot);
      database.prepare('UPDATE appointments SET doorId = ? WHERE id = ?').run(6, linked.id);
      database.exec(`CREATE TRIGGER reject_test_edit BEFORE UPDATE ON dock_requests
        WHEN NEW.container_number = 'ROLLBACK' BEGIN SELECT RAISE(ABORT, 'Test edit failure'); END;`);
      assert.equal((await edit(finalSnapshot, { ...finalSnapshot, containerNumber: 'ROLLBACK' })).status, 500);
      assert.deepEqual(await snapshot(), finalSnapshot);
      assert.equal((database.prepare('SELECT pickupNumber FROM appointments WHERE id = ?').get(linked.id) as { pickupNumber: string }).pickupNumber, 'FINAL');
      assert.deepEqual(updatedEvents, [linked.id], 'failed edits must not broadcast');
      database.exec('DROP TRIGGER reject_test_edit');
      assert.equal(await service.close(editId), true);
      assert.equal((await edit(finalSnapshot, finalSnapshot)).status, 409);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    console.log('PASS: approval creates one linked appointment, rollback, migration, replies, HTTP validation, and no driver/door changes');
    console.log('PASS: denial preserves its audit trail, removes requests from active counts, rejects further changes, and creates no appointment');
  } finally {
    database.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
