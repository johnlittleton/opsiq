import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseService } from './database';
import { DatabaseService as PostgresDatabaseService } from './database-postgres-complete';
import { filterPalletHistory, MAX_PALLET_CASES } from '../shared/palletInventory';

const schema = `
  CREATE TABLE pallet_tracker_locations (
    placardCode TEXT PRIMARY KEY, locationType TEXT NOT NULL, coolerPlacard TEXT, isActive INTEGER NOT NULL,
    createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
  );
  CREATE TABLE pallet_tracker_inventory (
    palletTag TEXT PRIMARY KEY, customer TEXT, cases INTEGER CHECK (cases > 0),
    locationType TEXT NOT NULL, coolerPlacard TEXT, lanePlacard TEXT, position INTEGER,
    receivedAt TEXT NOT NULL, updatedAt TEXT NOT NULL
  );
  CREATE TABLE pallet_tracker_location_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, palletTag TEXT, customer TEXT,
    cases INTEGER CHECK (cases > 0), remainingCases INTEGER CHECK (remainingCases >= 0),
    fromLocation TEXT, toLocation TEXT, referenceNumber TEXT, scannedBy TEXT NOT NULL, scannedAt TEXT NOT NULL
  );
  CREATE TABLE pallet_tracker_migrations (migrationKey TEXT PRIMARY KEY, appliedAt TEXT NOT NULL);
  INSERT INTO pallet_tracker_migrations VALUES ('legacy-pallet-scans-to-location-inventory-v1', '2026-01-01');
  INSERT INTO pallet_tracker_locations VALUES ('4', 'COOLER', NULL, 1, '2026-01-01', '2026-01-01');
  INSERT INTO pallet_tracker_locations VALUES ('inactive', 'COOLER', NULL, 0, '2026-01-01', '2026-01-01');
  INSERT INTO pallet_tracker_locations VALUES ('lane', 'LANE', '4', 1, '2026-01-01', '2026-01-01');
`;
const snakeCase = (value: string) => value.replace(/[a-z][A-Z]/g, pair => `${pair[0]}_${pair[1].toLowerCase()}`);

function fixture(postgres: boolean) {
  const nativeDb = new Database(':memory:');
  nativeDb.exec(postgres ? snakeCase(schema) : schema);
  const queries: string[] = [];
  const service = postgres
    ? Object.create(PostgresDatabaseService.prototype) as PostgresDatabaseService
    : Object.create(DatabaseService.prototype) as DatabaseService;
  if (postgres) {
    // Execute PostgreSQL's parameterized writes against an isolated SQL database; no cloud connection.
    const query = async (sql: string, values: unknown[] = []) => {
      queries.push(sql);
      const bindings: unknown[] = [];
      const translated = sql.replace(/\s+FOR (UPDATE|SHARE)/g, '').replace(/ILIKE/g, 'LIKE')
        .replace(/\$(\d+)/g, (_, index: string) => {
          bindings.push(values[Number(index) - 1]);
          return '?';
        });
      if (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*$/.test(translated)) {
        nativeDb.exec(translated);
        return { rows: [] };
      }
      const statement = nativeDb.prepare(translated);
      return statement.reader ? { rows: statement.all(...bindings) } : { rows: [], rowCount: statement.run(...bindings).changes };
    };
    Object.assign(service, { pool: { query, connect: async () => ({ query, release: () => undefined }) } });
  } else {
    Object.assign(service, { db: nativeDb });
  }
  const receive = (palletTag = 'P1', customer = 'Customer A', cases = 50) =>
    service.receivePalletIntoReceiving({ palletTag, customer, cases, coolerPlacard: '4', scannedBy: 'Receiver' });
  const ship = (cases: number, palletTag = 'P1', startingCases?: number) =>
    service.shipPalletFromInventory({ palletTag, cases, startingCases, referenceNumber: 'SO-1', scannedBy: 'Shipper' });
  return { nativeDb, service, receive, ship, queries, sql: (value: string) => postgres ? snakeCase(value) : value };
}

for (const postgres of [false, true]) {
  const backend = postgres ? 'PostgreSQL SQL adapter' : 'SQLite';

  test(`${backend}: receive directly into a cooler with case quantity; reject duplicates and invalid inputs`, async () => {
    const { nativeDb, service, receive } = fixture(postgres);
    try {
      const pallet = await receive();
      assert.equal(pallet.cases, 50);
      assert.equal(pallet.customer, 'Customer A');
      assert.equal(pallet.locationType, 'COOLER');
      assert.equal(pallet.coolerPlacard, '4');
      assert.equal(pallet.lanePlacard, null);
      assert.equal(pallet.position, null);
      const history = await service.getPalletLocationHistory();
      assert.equal(history.events.length, 1);
      assert.deepEqual([history.events[0].cases, history.events[0].remainingCases, history.events[0].toLocation], [50, 50, '4']);
      await assert.rejects(receive(), /already in inventory/);
      for (const cases of [0, -1, 1.5, NaN, Infinity, MAX_PALLET_CASES + 1]) {
        await assert.rejects(receive('INVALID', 'Customer A', cases), /whole number/);
      }
      for (const cases of [null, undefined, '50', true]) {
        const input = JSON.parse(JSON.stringify({ palletTag: 'INVALID', customer: 'Customer A', coolerPlacard: '4', cases, scannedBy: 'Receiver' }));
        await assert.rejects(service.receivePalletIntoReceiving(input), /whole number/);
      }
      for (const coolerPlacard of ['', 'inactive', 'lane', 'unknown']) {
        await assert.rejects(service.receivePalletIntoReceiving({
          palletTag: 'INVALID', customer: 'Customer A', cases: 10, coolerPlacard, scannedBy: 'Receiver',
        }), /Cooler/);
      }
      await assert.rejects(receive('INVALID', ''), /Customer is required/);
      assert.equal((await service.getPalletLocationHistory()).events.length, 1);
      assert.equal((await service.getPalletLocationInventory()).pallets.length, 1);
    } finally { nativeDb.close(); }
  });

  test(`${backend}: partial and final shipments preserve case history and roll back failed saves`, async () => {
    const { nativeDb, service, receive, ship, sql, queries } = fixture(postgres);
    try {
      const original = await receive();
      const partial = await ship(20);
      assert.deepEqual([partial.cases, partial.remainingCases, partial.fromLocation], [20, 30, '4']);
      const remaining = (await service.getPalletLocationInventory()).pallets[0];
      assert.equal(remaining.cases, 30);
      assert.equal(remaining.receivedAt, original.receivedAt);
      assert.equal(remaining.customer, original.customer);
      await assert.rejects(ship(31), /Only 30 cases/);
      await assert.rejects(ship(1, 'P1', 100), /already has a case count/);
      await assert.rejects(service.shipPalletFromInventory({
        palletTag: 'P1', cases: 1, referenceNumber: '', scannedBy: 'Shipper',
      }), /sales order or pick ticket/);
      nativeDb.exec(sql(`CREATE TRIGGER fail_ship BEFORE INSERT ON pallet_tracker_location_events
        WHEN NEW.action = 'SHIPPED' BEGIN SELECT RAISE(ABORT, 'Test history failure'); END;`));
      await assert.rejects(ship(10), /Test history failure/);
      assert.equal((await service.getPalletLocationInventory()).pallets[0].cases, 30);
      await assert.rejects(ship(30), /Test history failure/);
      assert.equal((await service.getPalletLocationInventory()).pallets[0].cases, 30, 'failed final shipment must restore the deleted pallet');
      nativeDb.exec('DROP TRIGGER fail_ship');
      assert.equal((await ship(30)).remainingCases, 0);
      await assert.rejects(ship(1), /not in inventory/);
      const history = await service.getPalletLocationHistory('', 'Customer A');
      assert.equal(history.pallets.length, 0);
      assert.deepEqual(history.events.map(event => [event.action, event.cases, event.remainingCases, event.customer]),
        [['SHIPPED', 30, 0, 'Customer A'], ['SHIPPED', 20, 30, 'Customer A'], ['RECEIVED', 50, 50, 'Customer A']]);
      assert.ok(history.customers.includes('Customer A'), 'customer must remain selectable after all pallets ship');
      if (postgres) assert.ok(queries.some(query => /pallet_tag = \$1 FOR UPDATE/.test(query)));
    } finally { nativeDb.close(); }
  });

  test(`${backend}: legacy unknown cases require an explicit counted balance without rewriting old history`, async () => {
    const { nativeDb, service, ship, sql } = fixture(postgres);
    try {
      nativeDb.exec(sql(`
        INSERT INTO pallet_tracker_inventory VALUES ('LEGACY', 'Legacy customer', NULL, 'COOLER', '4', 'lane', 2, '2025-01-01', '2025-01-01');
        INSERT INTO pallet_tracker_location_events (action, palletTag, customer, scannedBy, scannedAt)
          VALUES ('RECEIVED', 'LEGACY', 'Legacy customer', 'Original Receiver', '2025-01-01');
      `));
      await assert.rejects(ship(20, 'LEGACY'), /case count is not recorded/);
      await assert.rejects(ship(20, 'LEGACY', 10), /Only 10 cases/);
      nativeDb.exec(`CREATE TRIGGER fail_ship BEFORE INSERT ON pallet_tracker_location_events
        WHEN NEW.action = 'SHIPPED' BEGIN SELECT RAISE(ABORT, 'Test history failure'); END;`);
      await assert.rejects(ship(20, 'LEGACY', 50), /Test history failure/);
      assert.equal((await service.getPalletLocationHistory()).events.length, 1, 'count event must also roll back');
      assert.equal((await service.getPalletLocationInventory()).pallets[0].cases, null);
      nativeDb.exec('DROP TRIGGER fail_ship');
      assert.equal((await ship(20, 'LEGACY', 50)).remainingCases, 30);
      const history = await service.getPalletLocationHistory();
      assert.equal(history.pallets[0].lanePlacard, 'lane');
      assert.equal(history.pallets[0].position, 2);
      assert.equal(history.pallets[0].receivedAt, '2025-01-01');
      assert.deepEqual(history.events.map(event => [event.action, event.cases, event.remainingCases]),
        [['SHIPPED', 20, 30], ['COUNTED', 50, 50], ['RECEIVED', null, null]]);
      assert.equal(history.events[2].scannedBy, 'Original Receiver');
      assert.equal(history.events[0].fromLocation, '4/lane/2');
      await ship(30, 'LEGACY');
      assert.equal((await service.getPalletLocationInventory()).pallets.length, 0);
    } finally { nativeDb.close(); }
  });

  test(`${backend}: exact customer filtering covers stock, shipments, search and historical-only customers`, async () => {
    const { nativeDb, service, receive, ship, sql } = fixture(postgres);
    try {
      await receive('A', 'Customer A', 10);
      await receive('AB', 'Customer AB', 25);
      await receive('GONE', 'History only', 5);
      await ship(5, 'GONE');
      nativeDb.exec(sql(`INSERT INTO pallet_tracker_inventory VALUES ('UNASSIGNED', NULL, NULL, 'RECEIVING', NULL, NULL, NULL, '2025-01-01', '2025-01-01')`));
      const selected = await service.getPalletLocationHistory('', 'Customer A');
      assert.deepEqual(selected.pallets.map(pallet => pallet.palletTag), ['A']);
      assert.deepEqual(selected.events.map(event => event.palletTag), ['A']);
      assert.deepEqual(selected.recentEvents.map(event => event.palletTag), ['A']);
      assert.deepEqual(selected.customers, ['Customer A', 'Customer AB', 'History only', 'Unassigned']);
      assert.equal((await service.getPalletLocationHistory('AB', 'Customer A')).events.length, 0);
      assert.equal((await service.getPalletLocationHistory('', 'History only')).events.length, 2);
      assert.deepEqual((await service.getPalletLocationHistory('', 'Unassigned')).pallets.map(pallet => pallet.palletTag), ['UNASSIGNED']);
    } finally { nativeDb.close(); }
  });
}

test('SQLite migrations preserve old stock and history with unknown quantities and are safe to reopen', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'opsiq-pallet-cases-'));
  const filename = path.join(directory, 'inventory.db');
  try {
    const oldDb = new Database(filename);
    oldDb.exec(schema.replace(/cases INTEGER CHECK \(cases > 0\),/g, '').replace(/remainingCases INTEGER CHECK \(remainingCases >= 0\),/g, ''));
    oldDb.exec(`INSERT INTO pallet_tracker_inventory VALUES ('OLD', 'Customer A', 'COOLER', '4', 'lane', 3, '2025-01-01', '2025-01-02');
      INSERT INTO pallet_tracker_location_events (action, palletTag, customer, scannedBy, scannedAt)
        VALUES ('RECEIVED', 'OLD', 'Customer A', 'Original Receiver', '2025-01-01');`);
    oldDb.close();
    for (let index = 0; index < 2; index += 1) {
      const service = new DatabaseService(filename);
      try {
        const history = await service.getPalletLocationHistory();
        assert.equal(history.pallets[0].cases, null);
        assert.equal(history.pallets[0].position, 3);
        assert.equal(history.pallets[0].receivedAt, '2025-01-01');
        assert.equal(history.events.length, 1);
        assert.equal(history.events[0].cases, null);
        assert.equal(history.events[0].remainingCases, null);
        const coolers = history.locations.filter(location => location.locationType === 'COOLER' && /^[1-8]$/.test(location.placardCode));
        assert.deepEqual(coolers.map(location => location.placardCode).sort(), ['1', '2', '3', '4', '5', '6', '7', '8']);
        assert.ok(coolers.every(location => location.isActive === 1));
        assert.ok(history.locations.some(location => location.placardCode === 'lane' && location.locationType === 'LANE'));
      } finally { service.close(); }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('SQLite competing partial shipments cannot overship the remaining case balance', async () => {
  const { nativeDb, service, receive, ship } = fixture(false);
  try {
    await receive();
    const results = await Promise.allSettled([ship(30), ship(30)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal((await service.getPalletLocationInventory()).pallets[0].cases, 20);
    assert.equal((await service.getPalletLocationHistory()).events.length, 2);
  } finally { nativeDb.close(); }
});

test('Receiving and Shipping page histories remain separate, customer-filtered, and include records older than the recent feed', async () => {
  const { nativeDb, service, receive, ship } = fixture(false);
  try {
    for (let index = 1; index <= 55; index += 1) await receive(`A-${index}`, 'Customer A', 50);
    await receive('B-1', 'Customer B', 75);
    await ship(20, 'A-1');
    const history = await service.getPalletLocationHistory();
    assert.equal(history.recentEvents.length, 50);
    const receiving = filterPalletHistory(history.events, 'RECEIVED', 'Customer A');
    assert.equal(receiving.length, 55);
    assert.ok(receiving.some(event => event.palletTag === 'A-1'), 'old receipts must not disappear beyond the recent feed');
    assert.equal(filterPalletHistory(history.events, 'RECEIVED', 'Customer B')[0].palletTag, 'B-1');
    const shipping = filterPalletHistory(history.events, 'SHIPPED', 'Customer A', 'so-1');
    assert.equal(shipping.length, 1);
    assert.deepEqual([shipping[0].palletTag, shipping[0].cases, shipping[0].remainingCases], ['A-1', 20, 30]);
    assert.equal(filterPalletHistory(history.events, 'SHIPPED', 'Customer B').length, 0);
    assert.equal(filterPalletHistory(history.events, 'RECEIVED', 'Customer A', 'SO-1').length, 0);
  } finally { nativeDb.close(); }
});
