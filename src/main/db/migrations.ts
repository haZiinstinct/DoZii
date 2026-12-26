import { copyFileSync, existsSync, renameSync, unlinkSync } from 'fs'

/**
 * Minimales Migrationssystem auf Basis von PRAGMA user_version.
 *
 * Regeln:
 * - Jede Migration läuft in einer eigenen Transaktion und hebt user_version an.
 * - Migration 1 ist die Baseline: idempotentes CREATE TABLE IF NOT EXISTS.
 *   Dadurch landen frische DBs UND Bestands-DBs (user_version=0, Tabellen
 *   existieren bereits) identisch bei Version 1.
 * - Ab Version 2 wird vor der Migration ein Datei-Backup erstellt
 *   (dozii.db.bak-v<n>), WAL vorher eingeklappt.
 *
 * Das SqliteDb-Interface ist eine strukturelle Teilmenge von better-sqlite3
 * (Produktion) und node:sqlite DatabaseSync (Tests) - so brauchen Unit-Tests
 * kein für die Electron-ABI kompiliertes Native-Modul.
 */

export interface SqliteDb {
  exec(sql: string): unknown
  prepare(sql: string): { get(...params: unknown[]): unknown }
}

interface Migration {
  version: number
  up: (db: SqliteDb) => void
}

const BASELINE_SQL = `
  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    filename TEXT NOT NULL,
    original_path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    page_count INTEGER,
    word_count INTEGER,
    detected_language TEXT,
    extracted_text TEXT NOT NULL DEFAULT '',
    thumbnail_path TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS analyses (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    mode TEXT NOT NULL,
    prompt TEXT NOT NULL,
    result TEXT NOT NULL,
    structured_result TEXT,
    model_used TEXT NOT NULL,
    duration_ms INTEGER,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    model_used TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS first_impressions (
    document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    document_type TEXT NOT NULL,
    recommended_mode TEXT NOT NULL,
    first_impression TEXT NOT NULL,
    model_used TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_messages_document ON chat_messages(document_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_analyses_document ON analyses(document_id);
  CREATE INDEX IF NOT EXISTS idx_analyses_created ON analyses(created_at);
  CREATE INDEX IF NOT EXISTS idx_documents_created ON documents(created_at);
`

// v2: Fristen-Radar. Pro Dokument berechnete Fristen mit Beleg-Zitat.
const DEADLINES_SQL = `
  CREATE TABLE IF NOT EXISTS deadlines (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    due_date TEXT NOT NULL,
    start_date TEXT,
    period_text TEXT,
    quote TEXT NOT NULL,
    confidence TEXT NOT NULL,
    source TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_deadlines_document ON deadlines(document_id);
  CREATE INDEX IF NOT EXISTS idx_deadlines_due ON deadlines(due_date);
`

// v3: Merkt sich, ob der Text per Texterkennung entstanden ist. Wichtig fuer
// die Warnung in der UI - OCR verwechselt Ziffern, und bei einem Bescheid
// haengt an einer Ziffer viel.
const OCR_FLAG_SQL = `
  ALTER TABLE documents ADD COLUMN ocr_used INTEGER NOT NULL DEFAULT 0;
`

// v4: Hinweis aus dem Import (z.B. "3 von 20 Seiten konnten nicht erkannt
// werden"). Stand vorher nur im Logfile - der Nutzer sah ein scheinbar
// vollstaendiges Dokument, dem in Wahrheit Seiten fehlten.
const IMPORT_WARNING_SQL = `
  ALTER TABLE documents ADD COLUMN import_warning TEXT;
`

// v5: Vorbehalte zum Ergebnis als Daten statt als angehaengter Fliesstext.
// Der Hinweis "gekuerzt" bzw. "in N Abschnitten analysiert" hing bisher hinten
// am Markdown - die strukturierten Karten-Ansichten (Zeugnis, Vertrag) zeigen
// aber gar kein Markdown, dort war der Vorbehalt unsichtbar.
const ANALYSIS_NOTICE_SQL = `
  ALTER TABLE analyses ADD COLUMN notice TEXT;
`

// v6: Spaetestes Fristende mit Bekanntgabefiktion. Ohne das zeigte DoZii eine
// ab Bescheiddatum gerechnete Frist als "abgelaufen", waehrend sie wegen der
// vier Tage Postlaufzeit noch lief.
const LATEST_DUE_DATE_SQL = `
  ALTER TABLE deadlines ADD COLUMN latest_due_date TEXT;
`

// v7: Fristbegruendung als Schluessel plus Werte. `note` ist ein fertiger
// deutscher Satz und liess sich in den anderen acht Sprachen nicht anzeigen.
const NOTE_PARTS_SQL = `
  ALTER TABLE deadlines ADD COLUMN note_parts TEXT;
`

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: (db) => {
      db.exec(BASELINE_SQL)
    }
  },
  {
    version: 2,
    up: (db) => {
      db.exec(DEADLINES_SQL)
    }
  },
  {
    version: 3,
    up: (db) => {
      db.exec(OCR_FLAG_SQL)
    }
  },
  {
    version: 4,
    up: (db) => {
      db.exec(IMPORT_WARNING_SQL)
    }
  },
  {
    version: 5,
    up: (db) => {
      db.exec(ANALYSIS_NOTICE_SQL)
    }
  },
  {
    version: 6,
    up: (db) => {
      db.exec(LATEST_DUE_DATE_SQL)
    }
  },
  {
    version: 7,
    up: (db) => {
      db.exec(NOTE_PARTS_SQL)
    }
  }
]

export interface MigrationResult {
  from: number
  to: number
}

function getUserVersion(db: SqliteDb): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number | bigint }
  return Number(row.user_version)
}

/**
 * Sicherung vor einer Migration - aber immer nur EINE.
 *
 * Frueher entstand pro Migration eine eigene Vollkopie. Nach vier Migrationen
 * lagen vier unverschluesselte Kopien saemtlicher Dokumente, Analysen und
 * Chats im Nutzerverzeichnis, ohne dass das jemand sagt oder aufraeumt. Die
 * Sicherung soll ein gescheitertes Update auffangen, kein Archiv anlegen.
 */
function backupBeforeMigration(db: SqliteDb, dbPath: string, targetVersion: number): string {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const target = `${dbPath}.bak`
  const tmp = `${target}.tmp`
  // Atomar ueber .tmp -> rename, damit bei voller Platte eine vorhandene
  // Sicherung nicht vorher geloescht und zerstoert wird.
  copyFileSync(dbPath, tmp)
  renameSync(tmp, target)
  // Alte, versionierte Sicherungen frueherer DoZii-Staende aufraeumen.
  for (let version = 2; version <= targetVersion; version++) {
    const legacy = `${dbPath}.bak-v${version}`
    if (!existsSync(legacy)) continue
    try {
      unlinkSync(legacy)
    } catch {
      // Nicht kritisch - die Datei bleibt dann eben liegen.
    }
  }
  return target
}

/**
 * Führt alle ausstehenden Migrationen aus. Wirft bei Fehlern - der Aufrufer
 * entscheidet, wie er den Nutzer informiert. Nach einem Fehler ist die DB
 * unverändert (Rollback pro Migration, Backup bei Bestands-DBs).
 * dbPath: Pfad der DB-Datei für Backups; weglassen bei In-Memory-DBs (Tests).
 */
export function runMigrations(db: SqliteDb, opts?: { dbPath?: string }): MigrationResult {
  const from = getUserVersion(db)
  const latestVersion = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0
  if (from > latestVersion) {
    throw new Error(
      `Datenbank-Version (${from}) ist neuer als diese DoZii-Version (unterstützt bis v${latestVersion}). Bitte DoZii aktualisieren.`
    )
  }

  const pending = MIGRATIONS.filter((m) => m.version > from)
  if (pending.length === 0) return { from, to: from }

  // Hoechstens EIN Backup pro Migrationslauf, und nur bei bestehenden DBs
  // (from > 0) - frische DBs brauchen keine leere Sicherung.
  let backupPath: string | null = null
  if (from > 0 && opts?.dbPath) {
    backupPath = backupBeforeMigration(db, opts.dbPath, latestVersion)
  }

  let current = from
  for (const migration of pending) {
    db.exec('BEGIN')
    try {
      migration.up(db)
      db.exec(`PRAGMA user_version = ${migration.version}`)
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // SQLite hat bei SQLITE_FULL/IOERR ggf. schon selbst zurueckgerollt.
      }
      throw err
    }
    current = migration.version
  }

  // Alle Migrationen geglueckt -> unverschluesselte Sicherung wieder loeschen,
  // damit spaeter geloeschte sensible Dokumente dort nicht liegen bleiben.
  if (backupPath && existsSync(backupPath)) {
    try {
      unlinkSync(backupPath)
    } catch {
      /* nicht kritisch */
    }
  }

  return { from, to: current }
}
