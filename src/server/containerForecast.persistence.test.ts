import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { DatabaseService } from './database';
import { DatabaseService as PostgresDatabaseService } from './database-postgres-complete';

const nativeDb = new Database(':memory:');
nativeDb.exec(`CREATE TABLE container_forecasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  steamshipLine TEXT,
  vessel TEXT NOT NULL,
  containerNumber TEXT NOT NULL UNIQUE,
  customer TEXT,
  commodity TEXT,
  carrier TEXT,
  carrierType TEXT,
  chassis TEXT,
  weight REAL,
  addonCharge REAL,
  overweightPermit INTEGER NOT NULL DEFAULT 0,
  permitNumber TEXT,
  ndNtNumber TEXT,
  rateconNumber TEXT,
  rateAmount REAL,
  pickupNumber TEXT,
  pickupScac TEXT,
  driverLoad TEXT,
  portAppointmentNumber TEXT,
  deliveryEta TEXT,
  dropOffLocation TEXT NOT NULL,
  emptyReturnDate TEXT,
  emptyLastFreeDay TEXT,
  fullPickupLastFreeDay TEXT,
  emptyReturnDriver TEXT,
  vesselEta TEXT,
  releaseStatus TEXT NOT NULL DEFAULT 'Pending',
  dispatchStatus TEXT NOT NULL DEFAULT 'Pending',
  tirDocumentFile TEXT,
  deliveryOrderFile TEXT,
  notes TEXT,
  createdBy TEXT NOT NULL,
  updatedBy TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
)`);
const database = Object.create(DatabaseService.prototype) as DatabaseService;
Object.assign(database, { db: nativeDb });

async function run() {
  try {
    const first = await database.createContainerForecast({
      vessel: 'MAERSK TEST', containerNumber: 'mnbu3845659', chassis: 'DCLZ415196', weight: 61271,
      overweightPermit: true, permitNumber: 'PERMIT-1', ndNtNumber: 'NT643', rateconNumber: 'RC-1',
      rateAmount: 625, pickupNumber: '7623', pickupScac: 'HOLT', driverLoad: 'BRYAN',
      steamshipLine: 'MAERSK', customer: 'Sample Customer', commodity: 'Frozen', carrier: 'HOLT', carrierType: 'Outside', addonCharge: 25,
      portAppointmentNumber: 'PORT-1', deliveryEta: '2026-11-02T15:00', dropOffLocation: 'Outside Yard A',
      vesselEta: '2026-10-30', emptyReturnDate: '2026-11-03', emptyLastFreeDay: '2026-11-04',
      fullPickupLastFreeDay: '2026-11-05', emptyReturnDriver: 'BRYAN', releaseStatus: 'Released',
    }, 'Test User');
    assert.equal(first.containerNumber, 'MNBU3845659');
    assert.equal(first.createdBy, 'Test User');
    assert.equal(first.overweightPermit, 1);
    assert.equal(first.steamshipLine, 'MAERSK');
    assert.equal(first.addonCharge, 25);
    assert.equal(first.fullPickupLastFreeDay, '2026-11-05');
    assert.equal(first.carrierType, 'Outside');
    await assert.rejects(database.createContainerForecast({ vessel: 'OTHER', containerNumber: 'MNBU3845659', dropOffLocation: 'Other' }, 'Test User'));

    await database.createContainerForecast({ vessel: 'MAERSK TEST', containerNumber: 'MSCU0000001', dropOffLocation: 'Outside Yard A', vesselEta: '2026-11-01' }, 'Test User');
    await database.createContainerForecast({ vessel: 'COSTA TEST', containerNumber: 'MSCU0000002', dropOffLocation: 'Americold Vineland', vesselEta: '2026-11-20', overweightPermit: true }, 'Test User');

    const filtered = await database.listContainerForecasts({ location: 'Outside Yard A', search: 'mnbu' });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].containerNumber, 'MNBU3845659');

    const summary = await database.getContainerForecastSummary({ startDate: '2026-11-01', endDate: '2026-11-30' });
    assert.equal(summary.length, 2);
    assert.equal(summary.find((row: any) => row.vessel === 'MAERSK TEST')?.containerCount, 1);
    assert.equal(summary.find((row: any) => row.dropOffLocation === 'Americold Vineland')?.overweightCount, 1);

    const updated = await database.updateContainerForecast(first.id, { releaseStatus: 'On Hold', weight: 62000, dispatchStatus: 'Dispatched' }, 'Dispatcher');
    assert.equal(updated.releaseStatus, 'On Hold');
    assert.equal(updated.dispatchStatus, 'Dispatched');
    assert.equal(updated.updatedBy, 'Dispatcher');
    assert.equal(updated.carrierType, 'Outside', 'status changes must preserve carrier classification');
    assert.equal((await database.updateContainerForecast(first.id, { carrierType: 'Slingshot' }, 'Dispatcher')).carrierType, 'Slingshot');
    assert.equal((await database.listContainerForecasts({ search: 'MSCU0000001' }))[0].carrierType, null, 'legacy records remain unclassified');
    assert.equal(await database.deleteContainerForecast(first.id), true);
    assert.equal(await database.deleteContainerForecast(first.id), false);
    console.log('PASS: isolated container forecast create, unique container, outside location, filter, vessel/location summary, edit, and delete');

    let pgRow: Record<string, unknown> = {};
    const postgres = Object.create(PostgresDatabaseService.prototype) as PostgresDatabaseService;
    Object.assign(postgres, { pool: { query: async (sql: string, values: unknown[]) => {
      const insert = sql.match(/INSERT INTO container_forecasts\s*\(([^)]+)\)/i);
      if (insert) {
        const columns = insert[1].split(',').map(value => value.trim());
        assert.equal(columns.length, values.length);
        pgRow = { id: 1 };
        columns.forEach((column, index) => { pgRow[column] = values[index]; });
      } else {
        const set = sql.match(/SET ([\s\S]+?) WHERE id/i);
        assert.ok(set);
        for (const assignment of set[1].split(', ')) {
          const parts = assignment.match(/^(\w+) = \$(\d+)$/);
          assert.ok(parts);
          pgRow[parts[1]] = values[Number(parts[2]) - 1];
        }
      }
      return { rows: [{ ...pgRow }] };
    } } });
    const pgCreated = await postgres.createContainerForecast({
      vessel: 'TEST', containerNumber: 'PG1', dropOffLocation: 'Test yard', carrier: 'Outside carrier', carrierType: 'Outside',
    }, 'Test');
    assert.equal(pgCreated.carrierType, 'Outside');
    assert.equal(pgCreated.carrier, 'Outside carrier');
    const pgUpdated = await postgres.updateContainerForecast(1, { carrierType: 'Slingshot', carrier: 'Slingshot' }, 'Test');
    assert.equal(pgUpdated.carrierType, 'Slingshot');
    assert.equal(pgUpdated.carrier, 'Slingshot');
    console.log('PASS: SQLite and PostgreSQL persist carrier type without changing carrier names or legacy records');
  } finally {
    nativeDb.close();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
