import type Database from 'better-sqlite3';
import type { Pool, PoolClient } from 'pg';
import { Router } from 'express';
import type {
  DockRequest, DockRequestMessage, DockRequestAppointment, DockRequestAppointmentContact, DockRequestAppointmentInput,
} from '../shared/dockRequests';

const tables = (id: string) => `
  CREATE TABLE IF NOT EXISTS dock_requests (
    id ${id}, door_id INTEGER NOT NULL, container_number TEXT NOT NULL,
    delivery_time TEXT NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL,
    created_at TEXT NOT NULL, initial_message TEXT NOT NULL, approved_by TEXT, approved_at TEXT,
    appointment_id INTEGER, appointment_confirmation TEXT, request_type TEXT NOT NULL DEFAULT 'Inbound',
    denied_by TEXT, denied_at TEXT
  );
  CREATE TABLE IF NOT EXISTS dock_request_messages (
    id ${id}, request_id INTEGER NOT NULL REFERENCES dock_requests(id),
    sender_name TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL
  );
`;

interface Storage {
  all<T>(sql: string, values?: unknown[]): Promise<T[]>;
  run(sql: string, values?: unknown[]): Promise<number>;
  insert(sql: string, values: unknown[]): Promise<number>;
  approve(id: number, user: string, contact: DockRequestAppointmentContact): Promise<DockRequestAppointment | null>;
  edit(id: number, expected: EditSnapshot, changes: EditDetails, user: string): Promise<DockRequestAppointment | null>;
}

interface EditDetails {
  doorId: number;
  type: DockRequest['type'];
  containerNumber: string;
  deliveryTime: string;
  message: string;
}
interface EditSnapshot extends EditDetails {
  status: 'pending' | 'approved';
}
class EditConflict extends Error {}

function assertEditable(request: RequestRow | undefined, expected: EditSnapshot) {
  if (!request || request.status !== expected.status || request.doorId !== expected.doorId
    || request.type !== expected.type || request.containerNumber !== expected.containerNumber
    || request.deliveryTime !== expected.deliveryTime || request.initialMessage !== expected.message) {
    throw new EditConflict('This request changed or is no longer editable. Close and reopen it before trying again.');
  }
}

function editAudit(request: RequestRow, changes: EditDetails): string {
  return `Request details edited:\nDoor: ${request.doorId} -> ${changes.doorId}\nType: ${request.type} -> ${changes.type}\nContainer: ${request.containerNumber} -> ${changes.containerNumber}\nDelivery: ${request.deliveryTime} -> ${changes.deliveryTime}\nOriginal message before edit: ${request.initialMessage}\nOriginal message after edit: ${changes.message}`;
}

function appointmentChanges(request: RequestRow, changes: EditDetails, appointment: {
  appointmentDate: string; appointmentTime: string; type: string; doorId: number | null;
  pickupNumber: string | null; notes: string | null;
}) {
  const oldInput = appointmentInput(request, { company: '', contactName: '', contactPhone: '' });
  if (appointment.appointmentDate !== oldInput.appointmentDate || appointment.appointmentTime !== oldInput.appointmentTime
    || appointment.type !== oldInput.type || appointment.doorId !== oldInput.doorId
    || appointment.pickupNumber !== oldInput.pickupNumber || appointment.notes !== oldInput.notes) {
    throw new EditConflict('The linked appointment was changed separately. Review it in the scheduler before editing this request.');
  }
  return appointmentInput({ ...request, doorId: changes.doorId, type: changes.type,
    containerNumber: changes.containerNumber, deliveryTime: changes.deliveryTime, initialMessage: changes.message },
  { company: '', contactName: '', contactPhone: '' });
}

function appointmentInput(request: RequestRow, contact: DockRequestAppointmentContact): DockRequestAppointmentInput {
  const date = new Date(request.deliveryTime);
  const localDate = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const localTime = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  // datetime-local requests retain the entered warehouse date/time, independent of server timezone.
  const wallTime = request.deliveryTime.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?$/);
  return {
    ...contact,
    appointmentDate: wallTime?.[1] || localDate,
    appointmentTime: wallTime?.[2] || localTime,
    type: request.type,
    doorId: request.doorId,
    pickupNumber: request.containerNumber,
    notes: `Dispatch dock request #${request.id}. Container: ${request.containerNumber}\n${request.initialMessage}`,
  };
}

export function sqliteDockRequestStorage(
  database: Database.Database,
  createAppointment: (input: DockRequestAppointmentInput) => DockRequestAppointment,
): Storage {
  database.exec(tables('INTEGER PRIMARY KEY AUTOINCREMENT'));
  const columns = database.prepare('PRAGMA table_info(dock_requests)').all() as { name: string }[];
  if (!columns.some(column => column.name === 'appointment_id')) database.exec('ALTER TABLE dock_requests ADD COLUMN appointment_id INTEGER');
  if (!columns.some(column => column.name === 'appointment_confirmation')) database.exec('ALTER TABLE dock_requests ADD COLUMN appointment_confirmation TEXT');
  if (!columns.some(column => column.name === 'request_type')) database.exec("ALTER TABLE dock_requests ADD COLUMN request_type TEXT NOT NULL DEFAULT 'Inbound'");
  if (!columns.some(column => column.name === 'denied_by')) database.exec('ALTER TABLE dock_requests ADD COLUMN denied_by TEXT');
  if (!columns.some(column => column.name === 'denied_at')) database.exec('ALTER TABLE dock_requests ADD COLUMN denied_at TEXT');
  return {
    async all<T>(sql: string, values: unknown[] = []) { return database.prepare(sql).all(...values) as T[]; },
    async run(sql, values = []) { return database.prepare(sql).run(...values).changes; },
    async insert(sql, values) { return Number(database.prepare(sql).run(...values).lastInsertRowid); },
    async approve(id, user, contact) {
      return database.transaction(() => {
        const request = database.prepare(`SELECT ${requestColumns} FROM dock_requests WHERE id = ? AND status = 'pending'`).get(id) as RequestRow | undefined;
        if (!request) return null;
        const appointment = createAppointment(appointmentInput(request, contact));
        database.prepare(`UPDATE dock_requests SET status = 'approved', approved_by = ?, approved_at = ?,
          appointment_id = ?, appointment_confirmation = ? WHERE id = ?`).run(
          user, new Date().toISOString(), appointment.id, appointment.confirmationNumber, id,
        );
        return appointment;
      }).immediate();
    },
    async edit(id, expected, changes, user) {
      return database.transaction(() => {
        const request = database.prepare(`SELECT ${requestColumns} FROM dock_requests WHERE id = ?`).get(id) as RequestRow | undefined;
        assertEditable(request, expected);
        if (!request) throw new EditConflict('Request not found.');
        let updated: DockRequestAppointment | null = null;
        if (request.status === 'approved') {
          const appointment = database.prepare('SELECT * FROM appointments WHERE id = ?').get(request.appointmentId) as
            (DockRequestAppointment & { appointmentDate: string; appointmentTime: string; type: string; doorId: number | null; pickupNumber: string | null; notes: string | null }) | undefined;
          if (!appointment) throw new EditConflict('The linked appointment no longer exists. Review the request before editing.');
          const next = appointmentChanges(request, changes, appointment);
          database.prepare(`UPDATE appointments SET appointmentDate = ?, appointmentTime = ?, type = ?, doorId = ?,
            pickupNumber = ?, notes = ?, updatedAt = ? WHERE id = ?`).run(next.appointmentDate, next.appointmentTime,
            next.type, next.doorId, next.pickupNumber, next.notes, new Date().toISOString(), appointment.id);
          updated = database.prepare('SELECT * FROM appointments WHERE id = ?').get(appointment.id) as DockRequestAppointment;
        }
        database.prepare(`UPDATE dock_requests SET door_id = ?, request_type = ?, container_number = ?, delivery_time = ?, initial_message = ? WHERE id = ?`)
          .run(changes.doorId, changes.type, changes.containerNumber, changes.deliveryTime, changes.message, id);
        database.prepare('INSERT INTO dock_request_messages (request_id, sender_name, text, created_at) VALUES (?, ?, ?, ?)')
          .run(id, user, editAudit(request, changes), new Date().toISOString());
        return updated;
      }).immediate();
    },
  };
}

export function postgresDockRequestStorage(
  pool: Pool,
  createAppointment: (input: DockRequestAppointmentInput, client: PoolClient) => Promise<DockRequestAppointment>,
): Storage {
  let ready: Promise<unknown> | undefined;
  const initialize = () => {
    if (!ready) ready = pool.query(`${tables('SERIAL PRIMARY KEY')}
      ALTER TABLE dock_requests ADD COLUMN IF NOT EXISTS appointment_id INTEGER;
      ALTER TABLE dock_requests ADD COLUMN IF NOT EXISTS appointment_confirmation TEXT;
      ALTER TABLE dock_requests ADD COLUMN IF NOT EXISTS request_type TEXT NOT NULL DEFAULT 'Inbound';
      ALTER TABLE dock_requests ADD COLUMN IF NOT EXISTS denied_by TEXT;
      ALTER TABLE dock_requests ADD COLUMN IF NOT EXISTS denied_at TEXT;
    `).catch((error) => { ready = undefined; throw error; });
    return ready;
  };
  const query = async (sql: string, values: unknown[]) => {
    await initialize();
    let index = 0;
    return pool.query(sql.replace(/\?/g, () => `$${++index}`), values);
  };
  return {
    async all<T>(sql: string, values: unknown[] = []) { return (await query(sql, values)).rows as T[]; },
    async run(sql, values = []) { return (await query(sql, values)).rowCount || 0; },
    async insert(sql, values) { return Number((await query(`${sql} RETURNING id`, values)).rows[0].id); },
    async approve(id, user, contact) {
      await initialize();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await client.query<RequestRow>(
          `SELECT ${requestColumns} FROM dock_requests WHERE id = $1 AND status = 'pending' FOR UPDATE`, [id],
        );
        const request = result.rows[0];
        if (!request) {
          await client.query('ROLLBACK');
          return null;
        }
        const appointment = await createAppointment(appointmentInput(request, contact), client);
        await client.query(`UPDATE dock_requests SET status = 'approved', approved_by = $1, approved_at = $2,
          appointment_id = $3, appointment_confirmation = $4 WHERE id = $5`,
        [user, new Date().toISOString(), appointment.id, appointment.confirmationNumber, id]);
        await client.query('COMMIT');
        return appointment;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    async edit(id, expected, changes, user) {
      await initialize();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const request = (await client.query<RequestRow>(`SELECT ${requestColumns} FROM dock_requests WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        assertEditable(request, expected);
        if (!request) throw new EditConflict('Request not found.');
        let updated: DockRequestAppointment | null = null;
        if (request.status === 'approved') {
          const result = await client.query(`SELECT *, appointment_date AS "appointmentDate", appointment_time AS "appointmentTime",
            door_id AS "doorId", pickup_number AS "pickupNumber" FROM appointments WHERE id = $1 FOR UPDATE`, [request.appointmentId]);
          const appointment = result.rows[0];
          if (!appointment) throw new EditConflict('The linked appointment no longer exists. Review the request before editing.');
          const next = appointmentChanges(request, changes, appointment);
          const updatedResult = await client.query(`UPDATE appointments SET appointment_date = $1, appointment_time = $2, type = $3,
            door_id = $4, pickup_number = $5, notes = $6, updated_at = $7 WHERE id = $8 RETURNING *`,
          [next.appointmentDate, next.appointmentTime, next.type, next.doorId, next.pickupNumber, next.notes, new Date().toISOString(), appointment.id]);
          updated = Object.fromEntries(Object.entries(updatedResult.rows[0]).map(([key, value]) =>
            [key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), value])) as DockRequestAppointment;
        }
        await client.query(`UPDATE dock_requests SET door_id = $1, request_type = $2, container_number = $3, delivery_time = $4, initial_message = $5 WHERE id = $6`,
          [changes.doorId, changes.type, changes.containerNumber, changes.deliveryTime, changes.message, id]);
        await client.query('INSERT INTO dock_request_messages (request_id, sender_name, text, created_at) VALUES ($1, $2, $3, $4)',
          [id, user, editAudit(request, changes), new Date().toISOString()]);
        await client.query('COMMIT');
        return updated;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

type RequestRow = Omit<DockRequest, 'messages'> & { initialMessage: string };
const requestColumns = `id, door_id AS "doorId", container_number AS "containerNumber",
  delivery_time AS "deliveryTime", status, created_by AS "createdBy", created_at AS "createdAt",
  initial_message AS "initialMessage", approved_by AS "approvedBy", approved_at AS "approvedAt",
  appointment_id AS "appointmentId", appointment_confirmation AS "appointmentConfirmation", request_type AS "type",
  denied_by AS "deniedBy", denied_at AS "deniedAt"`;
const messageColumns = `id, request_id AS "requestId", sender_name AS "senderName", text, created_at AS "createdAt"`;

export class DockRequestService {
  constructor(private readonly storage: Storage) {}

  async list(): Promise<DockRequest[]> {
    const requests = await this.storage.all<RequestRow>(`SELECT ${requestColumns} FROM dock_requests ORDER BY id DESC`);
    const messages = await this.storage.all<DockRequestMessage>(`SELECT ${messageColumns} FROM dock_request_messages ORDER BY id`);
    const byRequest = new Map<number, DockRequestMessage[]>();
    for (const message of messages) {
      const thread = byRequest.get(message.requestId) || [];
      thread.push(message);
      byRequest.set(message.requestId, thread);
    }
    return requests.map(({ initialMessage, ...request }) => ({
      ...request,
      messages: [
        { id: 0, requestId: request.id, senderName: request.createdBy, text: initialMessage, createdAt: request.createdAt },
        ...(byRequest.get(request.id) || []),
      ],
    }));
  }

  async create(doorId: number, containerNumber: string, deliveryTime: string, text: string, user: string, type: DockRequest['type'] = 'Inbound'): Promise<number> {
    const now = new Date().toISOString();
    return this.storage.insert(
      'INSERT INTO dock_requests (door_id, container_number, delivery_time, status, created_by, created_at, initial_message, request_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [doorId, containerNumber, deliveryTime, 'pending', user, now, text, type],
    );
  }

  async message(id: number, text: string, user: string): Promise<boolean> {
    const changed = await this.storage.run(
      `INSERT INTO dock_request_messages (request_id, sender_name, text, created_at)
       SELECT id, ?, ?, ? FROM dock_requests WHERE id = ? AND status IN ('pending', 'approved')`,
      [user, text, new Date().toISOString(), id],
    );
    return changed > 0;
  }

  async approve(id: number, user: string, contact: DockRequestAppointmentContact): Promise<DockRequestAppointment | null> {
    return this.storage.approve(id, user, contact);
  }

  async close(id: number): Promise<boolean> {
    return (await this.storage.run(`UPDATE dock_requests SET status = 'closed' WHERE id = ? AND status = 'approved'`, [id])) > 0;
  }

  async deny(id: number, user: string): Promise<boolean> {
    return (await this.storage.run(
      `UPDATE dock_requests SET status = 'denied', denied_by = ?, denied_at = ? WHERE id = ? AND status = 'pending'`,
      [user, new Date().toISOString(), id],
    )) > 0;
  }

  async edit(id: number, expected: EditSnapshot, changes: EditDetails, user: string): Promise<DockRequestAppointment | null> {
    return this.storage.edit(id, expected, changes, user);
  }
}

function validDetails(value: EditDetails): boolean {
  return value && Number.isInteger(value.doorId) && value.doorId >= 1 && value.doorId <= 39
    && (value.type === 'Inbound' || value.type === 'Outbound')
    && typeof value.containerNumber === 'string' && !!value.containerNumber.trim() && value.containerNumber.trim().length <= 100
    && typeof value.deliveryTime === 'string' && !!value.deliveryTime.trim() && !Number.isNaN(Date.parse(value.deliveryTime))
    && typeof value.message === 'string' && !!value.message.trim() && value.message.trim().length <= 2000;
}

export function createDockRequestRouter(
  service: DockRequestService,
  getUser: (header?: string) => Promise<{ name: string } | null>,
  onAppointmentCreated: (appointment: DockRequestAppointment) => void,
  onAppointmentUpdated: (appointment: DockRequestAppointment) => void = () => {},
) {
  const router = Router();
  router.use(async (req, res, next) => {
    try {
      const user = await getUser(req.headers.authorization);
      if (!user) return res.status(401).json({ error: 'Authentication required.' });
      res.locals.dockRequestUser = user.name;
      next();
    } catch (error) { next(error); }
  });
  router.get('/', async (_req, res, next) => {
    try { res.json(await service.list()); } catch (error) { next(error); }
  });
  router.post('/', async (req, res, next) => {
    const { doorId, containerNumber, deliveryTime, message, type } = req.body || {};
    if (!Number.isInteger(doorId) || doorId < 1 || doorId > 39 ||
        typeof containerNumber !== 'string' || !containerNumber.trim() || containerNumber.trim().length > 100 ||
        typeof deliveryTime !== 'string' || !deliveryTime.trim() || Number.isNaN(Date.parse(deliveryTime)) ||
        typeof message !== 'string' || !message.trim() || message.trim().length > 2000 ||
        (type !== 'Inbound' && type !== 'Outbound')) {
      return res.status(400).json({ error: 'Select Inbound or Outbound, a door, and provide a container, delivery time, and message.' });
    }
    try {
      const id = await service.create(doorId, containerNumber.trim(), deliveryTime, message.trim(), res.locals.dockRequestUser, type);
      res.status(201).json({ id });
    } catch (error) { next(error); }
  });
  router.post('/:id/messages', async (req, res, next) => {
    const id = Number(req.params.id);
    const text = req.body?.message;
    if (!Number.isSafeInteger(id) || id < 1 || typeof text !== 'string' || !text.trim() || text.trim().length > 2000) {
      return res.status(400).json({ error: 'Enter a message of up to 2,000 characters.' });
    }
    try {
      if (!await service.message(id, text.trim(), res.locals.dockRequestUser)) return res.status(409).json({ error: 'Request not found or already closed.' });
      res.status(201).json({ success: true });
    } catch (error) { next(error); }
  });
  router.post('/:id/edit', async (req, res, next) => {
    const id = Number(req.params.id);
    const { expected, changes } = req.body || {};
    if (!Number.isSafeInteger(id) || id < 1 || !validDetails(expected) || !validDetails(changes)
      || (expected.status !== 'pending' && expected.status !== 'approved')) {
      return res.status(400).json({ error: 'Provide valid request details and an editable request state.' });
    }
    try {
      const appointment = await service.edit(id, expected, { ...changes, containerNumber: changes.containerNumber.trim(), message: changes.message.trim() }, res.locals.dockRequestUser);
      if (appointment) onAppointmentUpdated(appointment);
      res.json({ success: true });
    } catch (error) {
      if (error instanceof EditConflict) return res.status(409).json({ error: error.message });
      next(error);
    }
  });
  router.post('/:id/:action(approve|close|deny)', async (req, res, next) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid request.' });
    try {
      if (req.params.action === 'approve') {
        const { company, contactName, contactPhone } = req.body || {};
        if ([company, contactName, contactPhone].some(value => typeof value !== 'string' || !value.trim() || value.trim().length > 200)) {
          return res.status(400).json({ error: 'Company, contact name, and contact phone are required to create the appointment.' });
        }
        const appointment = await service.approve(id, res.locals.dockRequestUser, {
          company: company.trim(), contactName: contactName.trim(), contactPhone: contactPhone.trim(),
        });
        if (!appointment) return res.status(409).json({ error: 'Request not found or already approved. Refresh to see its appointment.' });
        onAppointmentCreated(appointment);
        return res.json({ success: true, appointment });
      }
      if (req.params.action === 'deny') {
        if (!await service.deny(id, res.locals.dockRequestUser)) return res.status(409).json({ error: 'Request not found or no longer pending.' });
        return res.json({ success: true, requestId: id, status: 'denied' });
      }
      const changed = await service.close(id);
      if (!changed) return res.status(409).json({ error: 'Request not found or its status has changed.' });
      res.json({ success: true });
    } catch (error) { next(error); }
  });
  router.use((error: Error, _req: import('express').Request, res: import('express').Response, _next: import('express').NextFunction) => {
    console.error('Dock request failed:', error);
    res.status(500).json({ error: 'Unable to update dock requests. No appointment will be created unless approval succeeds.' });
  });
  return router;
}
