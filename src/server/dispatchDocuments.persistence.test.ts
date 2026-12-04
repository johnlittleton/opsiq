import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { DatabaseService } from './database';
import { DatabaseService as PostgresDatabaseService } from './database-postgres-complete';

test('dispatch documents use persistent database blob storage for SQLite and PostgreSQL', async () => {
  const sqlite = new Database(':memory:');
  sqlite.exec(`CREATE TABLE dock_checker_uploads (
    filename TEXT PRIMARY KEY, data BLOB NOT NULL, mimeType TEXT NOT NULL, createdAt TEXT NOT NULL
  )`);
  const sqliteService = Object.create(DatabaseService.prototype) as DatabaseService;
  Object.assign(sqliteService, { db: sqlite });
  const data = Buffer.from([0, 1, 2, 128, 255]);
  try {
    await sqliteService.saveDispatchDocument('dispatch.pdf', data, 'application/pdf');
    assert.deepEqual(await sqliteService.getDispatchDocument('dispatch.pdf'), { data, mimeType: 'application/pdf' });
    assert.deepEqual(await sqliteService.getDockCheckerUpload('dispatch.pdf'), { data, mimeType: 'application/pdf' });
    await sqliteService.deleteDispatchDocument('dispatch.pdf');
    assert.equal(await sqliteService.getDispatchDocument('dispatch.pdf'), null);
  } finally {
    sqlite.close();
  }

  const documents = new Map<string, { data: Buffer; mime_type: string }>();
  const postgresService = Object.create(PostgresDatabaseService.prototype) as PostgresDatabaseService;
  Object.assign(postgresService, {
    pool: {
      query: async (sql: string, values: unknown[] = []) => {
        if (sql.startsWith('INSERT INTO dock_checker_uploads')) {
          documents.set(String(values[0]), { data: values[1] as Buffer, mime_type: String(values[2]) });
          return { rows: [] };
        }
        if (sql.startsWith('SELECT data, mime_type FROM dock_checker_uploads')) {
          const item = documents.get(String(values[0]));
          return { rows: item ? [item] : [] };
        }
        if (sql.startsWith('DELETE FROM dock_checker_uploads')) {
          documents.delete(String(values[0]));
          return { rows: [] };
        }
        throw new Error(`Unexpected SQL in dispatch document test: ${sql}`);
      },
    },
  });
  await postgresService.saveDispatchDocument('dispatch.docx', data, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.deepEqual(await postgresService.getDispatchDocument('dispatch.docx'), {
    data, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  assert.deepEqual(await postgresService.getDockCheckerUpload('dispatch.docx'), {
    data, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  await postgresService.deleteDispatchDocument('dispatch.docx');
  assert.equal(await postgresService.getDispatchDocument('dispatch.docx'), null);
});
