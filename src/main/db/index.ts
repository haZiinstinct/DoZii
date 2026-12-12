import { app, dialog } from 'electron'
import { join } from 'path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import * as schema from './schema'
import { runMigrations } from './migrations'
import { logger } from '../services/logger.service'

let _db: ReturnType<typeof drizzle> | null = null
let _sqlite: Database.Database | null = null

export function getDb() {
  if (_db) return _db

  const dbPath = join(app.getPath('userData'), 'dozii.db')
  try {
    _sqlite = new Database(dbPath)
    _sqlite.pragma('journal_mode = WAL')
    _sqlite.pragma('foreign_keys = ON')
    _sqlite.pragma('busy_timeout = 5000')
    _sqlite.pragma('synchronous = NORMAL')
    // SQLites eingebautes lower() kann nur ASCII (A-Z) - Umlaute (Ä/Ö/Ü)
    // blieben gross, sodass Suchen nach "überweisung" oder "kündigung"
    // grossgeschriebene Treffer verfehlten.
    _sqlite.function('u_lower', (value: unknown) =>
      typeof value === 'string' ? value.toLowerCase() : ''
    )

    const result = runMigrations(_sqlite, { dbPath })
    if (result.from !== result.to) {
      logger.info('db', 'Datenbank migriert', { from: result.from, to: result.to })
    }
  } catch (err) {
    // Nie mit kaputter oder halbmigrierter DB weiterlaufen - Fehler zeigen und beenden.
    logger.error('db', 'Datenbank-Initialisierung fehlgeschlagen', {
      error: err instanceof Error ? err.message : String(err)
    })
    try {
      _sqlite?.close()
    } catch {
      /* ignore */
    }
    _sqlite = null
    dialog.showErrorBox(
      'DoZii - Datenbankfehler',
      'Die Datenbank konnte nicht geöffnet oder aktualisiert werden.\n\n' +
        `Details: ${err instanceof Error ? err.message : String(err)}\n\n` +
        `Datenbank-Datei: ${dbPath}\n` +
        'Ein automatisches Backup (.bak) liegt ggf. im selben Ordner.'
    )
    app.quit()
    throw err
  }

  _db = drizzle(_sqlite, { schema })
  return _db
}

export function closeDb() {
  if (_sqlite) {
    try {
      _sqlite.pragma('wal_checkpoint(PASSIVE)')
    } catch {
      /* ignore */
    }
    try {
      _sqlite.close()
    } catch {
      /* ignore */
    }
  }
  _sqlite = null
  _db = null
}

export { schema }
