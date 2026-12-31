import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrate } from 'drizzle-orm/node-sqlite/migrator';
import type { Config } from '../config.ts';

const migrationsFolder = fileURLToPath(new URL('../../../drizzle', import.meta.url));

export type Db = ReturnType<typeof openDb>;

/** Opens Loupe's database in its data directory (`:memory:` for tests) and applies migrations. */
export function openDb(target: Pick<Config, 'dataDir'> | ':memory:') {
    const file = target === ':memory:' ? target : path.join(target.dataDir, 'loupe.db');
    if (target !== ':memory:') mkdirSync(target.dataDir, { recursive: true });
    const client = new DatabaseSync(file, { enableForeignKeyConstraints: true });
    client.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    const db = drizzle({ client });
    migrate(db, { migrationsFolder });
    return db;
}

/**
 * Runs `work` as one transaction: its queries see one consistent state, and if it throws none of
 * its writes is kept. Code outside this module groups queries only through it.
 */
export function atomically<T>(db: Db, work: Parameters<typeof db.transaction<T>>[0]): T {
    return db.transaction(work);
}

/** Fails unless the database answers a trivial query: the health check. */
export function pingDb(db: Db) {
    db.$client.prepare('SELECT 1').get();
}

export function closeDb(db: Db) {
    db.$client.close();
}
