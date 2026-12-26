/**
 * Regelkatalog der gesetzlichen Regelfristen.
 *
 * Warum ein Katalog und kein Modell-Output: Sprachmodelle halluzinieren
 * Fristlaengen genauso bereitwillig wie Daten. Das Modell liefert nur den
 * Anker (Bezugsdatum + Zitat), die Dauer kommt aus dieser Tabelle - oder aus
 * einer im Dokument woertlich genannten Frist.
 *
 * Die Regeln sind Regelfaelle, kein Rechtsrat. Sonderfaelle (Zustellung im
 * Ausland, Wiedereinsetzung, abweichende Vertragsklauseln) bildet DoZii
 * bewusst nicht ab - deshalb bleibt das Zitat aus dem Dokument immer sichtbar.
 *
 * Keine Node-/DOM-APIs -> in Main- UND Renderer-Prozess nutzbar.
 */

import type { DeadlineKind, DeadlineNotePart, DeadlinePeriodUnit } from './types'

export interface DeadlineRule {
  kind: DeadlineKind
  periodValue: number
  periodUnit: DeadlinePeriodUnit
  /** Kurzbezeichnung fuer die UI. */
  label: string
  /** Fundstelle, wird dem Nutzer angezeigt. */
  legalBasis: string
  /** Zusatzhinweis, wenn die Regel auf einer Annahme beruht. */
  note?: string
  /** Uebersetzbare Form von `note`. */
  notePart?: DeadlineNotePart
}

// --- Stichwoerter zur Unterscheidung der Fallgruppen -------------------------

/** Einspruch gegen einen Steuerbescheid (§ 355 AO) statt Bussgeld (§ 67 OWiG). */
const STEUER_HINTS = [
  'steuerbescheid',
  'finanzamt',
  'einkommensteuer',
  'umsatzsteuer',
  'gewerbesteuer',
  'grundsteuer',
  'steuerfestsetzung',
  'steuernummer',
  'abgabenordnung',
  '355 ao'
]

/** Bussgeld-/Ordnungswidrigkeitenverfahren - der Regelfall beim Einspruch. */
const BUSSGELD_HINTS = [
  'bussgeld',
  'bussgeldbescheid',
  'verwarnungsgeld',
  'ordnungswidrigkeit',
  'owig',
  'anhoerungsbogen',
  'zeugenfragebogen',
  'fahrverbot'
]

/**
 * Arbeitsrecht: eine Klage gegen eine Kuendigung des Arbeitgebers geht ans
 * Arbeitsgericht, und dort laufen drei Wochen (§ 4 KSchG) - nicht der Monat
 * der VwGO. Versaeumt ist sie praktisch nicht heilbar.
 *
 * WICHTIG: Das blosse Wort "Arbeitgeber" steht auch in fast jedem Steuerbescheid
 * ("vom Arbeitgeber uebermittelte Daten") und Sozialbescheid (Jobcenter/Agentur
 * fuer Arbeit). Solche Behoerdenbescheide duerfen niemals als Arbeitsrecht
 * eingestuft werden - sonst verlieren sie ihre +4-Tage-Bekanntgabefiktion.
 */
const STRONG_EMPLOYMENT_HINTS = ['arbeitsgericht', 'kuendigungsschutz', 'kschg']

const SOFT_EMPLOYMENT_HINTS = ['arbeitsverhaeltnis', 'arbeitsvertrag', 'beschaeftigungsverhaeltnis']

const PUBLIC_AUTHORITY_HINTS = [
  'finanzamt',
  'steuerbescheid',
  'einkommensteuer',
  'jobcenter',
  'agentur fuer arbeit',
  'bundesagentur',
  'sozialgericht',
  'verwaltungsgericht',
  'krankenkasse',
  'rentenversicherung',
  'bussgeldbescheid'
]

/** Steht das Dokument im arbeitsrechtlichen Zusammenhang? */
export function isEmploymentContext(hint: string | undefined): boolean {
  if (!hint) return false
  const normalized = normalizeHint(hint)
  if (matches(normalized, STRONG_EMPLOYMENT_HINTS)) return true
  if (matches(normalized, PUBLIC_AUTHORITY_HINTS)) return false
  if (matches(normalized, SOFT_EMPLOYMENT_HINTS)) return true
  return normalized.includes('arbeitgeber') && normalized.includes('kuendig')
}

/**
 * Vergleichsform: Kleinschreibung, Umlaute/ss transliteriert, Paragraphen und
 * Satzzeichen zu Leerzeichen. So trifft 'bussgeld' auch "Bußgeldbescheid"
 * und '355 ao' auch "§ 355 AO".
 */
function normalizeHint(hint: string): string {
  return hint
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, ' ')
}

function matches(normalized: string, needles: readonly string[]): boolean {
  return needles.some((needle) => normalized.includes(needle))
}

/**
 * Uebliche gesetzliche Frist fuer diese Fristart, oder null, wenn es keine
 * gibt (Zahlungs-, Kuendigungs- und Mitwirkungsfristen stehen im Dokument,
 * nicht im Gesetz). `hint` ist Dokumenttext oder ein Stichwort daraus und
 * entscheidet die Fallgruppen (Bussgeld vs. Steuer, Belehrung vorhanden).
 */
export function defaultRuleFor(kind: DeadlineKind, hint?: string): DeadlineRule | null {
  const normalized = hint ? normalizeHint(hint) : ''

  switch (kind) {
    case 'widerspruch':
      // Gegen einen Bussgeldbescheid gibt es keinen Widerspruch, nur den
      // Einspruch mit zwei Wochen. Verwechselt das Modell beides, kaeme sonst
      // eine doppelt so lange Frist heraus.
      if (normalized.includes('bussgeldbescheid')) {
        return {
          kind,
          periodValue: 2,
          periodUnit: 'week',
          label: 'Einspruch gegen den Bußgeldbescheid',
          legalBasis: '§ 67 Abs. 1 OWiG',
          note: 'Das Dokument nennt einen Bußgeldbescheid: Dagegen hilft nur ein Einspruch, und der muss innerhalb von zwei Wochen eingehen.',
          notePart: { code: 'fineNotice' }
        }
      }
      /*
       * § 70 Abs. 1 VwGO / § 84 Abs. 1 SGG: ein Monat ab Bekanntgabe.
       *
       * Die Jahresfrist bei fehlender Belehrung (§ 58 Abs. 2 VwGO) bildet
       * DoZii bewusst nicht ab: ob eine Belehrung fehlt, laesst sich am Text
       * nicht sicher erkennen (OCR-Luecke, abgeschnittene Seite) - und ein
       * zu Unrecht versprochenes Jahr kostet den Widerspruch.
       */
      return {
        kind,
        periodValue: 1,
        periodUnit: 'month',
        label: 'Widerspruch',
        legalBasis: '§ 70 Abs. 1 VwGO / § 84 Abs. 1 SGG'
      }

    case 'einspruch':
      // Zwei Fallgruppen mit unterschiedlicher Dauer. Steuerbescheid gewinnt
      // auch dann, wenn eine Belehrung allgemein auf "Ordnungswidrigkeit" verweist,
      // solange kein Bussgeldbescheid/OWiG vorliegt.
      if (
        matches(normalized, STEUER_HINTS) &&
        !matches(normalized, [
          'bussgeldbescheid',
          'bussgeld',
          'owig',
          'verwarnungsgeld',
          'fahrverbot'
        ])
      ) {
        return {
          kind,
          periodValue: 1,
          periodUnit: 'month',
          label: 'Einspruch gegen den Steuerbescheid',
          legalBasis: '§ 355 Abs. 1 AO'
        }
      }
      // Default ist die kuerzere Bussgeldfrist: zu frueh gewarnt ist harmlos,
      // zu spaet gewarnt kostet das Rechtsmittel.
      return {
        kind,
        periodValue: 2,
        periodUnit: 'week',
        label: 'Einspruch gegen den Bußgeldbescheid',
        legalBasis: '§ 67 Abs. 1 OWiG',
        ...(matches(normalized, BUSSGELD_HINTS)
          ? {}
          : {
              note: 'Angenommen wurde ein Bußgeldbescheid; bei einem Steuerbescheid gilt ein Monat (§ 355 AO).',
              notePart: { code: 'assumedFine' }
            })
      }

    case 'klage':
      if (isEmploymentContext(hint)) {
        return {
          kind,
          periodValue: 3,
          periodUnit: 'week',
          label: 'Kündigungsschutzklage',
          legalBasis: '§ 4 KSchG',
          note: 'Kündigungsschreiben erkannt: Gegen eine Kündigung des Arbeitgebers muss innerhalb von drei Wochen nach Zugang Klage beim Arbeitsgericht erhoben werden. Gerechnet ab dem Datum des Schreibens - maßgeblich ist der Tag, an dem es dir zuging.',
          notePart: { code: 'dismissal' }
        }
      }
      return {
        kind,
        periodValue: 1,
        periodUnit: 'month',
        label: 'Klage',
        legalBasis: '§ 74 Abs. 1 VwGO'
      }

    case 'widerruf':
      return {
        kind,
        periodValue: 14,
        periodUnit: 'day',
        label: 'Widerruf',
        legalBasis: '§ 355 Abs. 2 BGB'
      }

    // Kein gesetzlicher Regelwert - die Dauer muss aus dem Dokument kommen.
    case 'zahlung':
    case 'kuendigung':
    case 'mitwirkung':
    case 'sonstige':
      return null

    default:
      return null
  }
}
