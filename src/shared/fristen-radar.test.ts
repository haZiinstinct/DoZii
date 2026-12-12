import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { findDeadlineAnchors, parseGermanDate } from './fristen-radar'
import { computeDeadline } from './deadline-calc'

const KOPF = 'Stadt Hagen\nAktenzeichen 12/345\n\nHagen, 26. Februar 2026\n\n'

describe('parseGermanDate', () => {
  it('liest den ausgeschriebenen Monat', () => {
    expect(parseGermanDate('26. Februar 2026')).toBe('2026-02-26')
    expect(parseGermanDate('1. März 2027')).toBe('2027-03-01')
  })

  it('liest die reine Ziffernschreibweise', () => {
    expect(parseGermanDate('05.11.2026')).toBe('2026-11-05')
  })

  it('weist Unsinn zurueck', () => {
    expect(parseGermanDate('kein Datum')).toBeNull()
    expect(parseGermanDate('45. Februar 2026')).toBeNull()
  })

  it('prueft den Kalender', () => {
    expect(parseGermanDate('31.02.2026')).toBeNull()
    expect(parseGermanDate('29.02.2026')).toBeNull()
    expect(parseGermanDate('29.02.2028')).toBe('2028-02-29')
    expect(parseGermanDate('12.13.2026')).toBeNull()
  })

  it('liest kein Datum aus einer laengeren Ziffernfolge', () => {
    expect(parseGermanDate('Az 126.02.2026')).toBeNull()
    expect(parseGermanDate('1.2.20261')).toBeNull()
  })
})

describe('Rechtsbehelfsfristen', () => {
  it('liest ausgeschriebene Zahlwoerter wie "vierzehn"', () => {
    const a = findDeadlineAnchors(
      KOPF + 'Sie koennen innerhalb von vierzehn Tagen nach Zustellung Einspruch einlegen.'
    )
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ kind: 'einspruch', periodValue: 14, periodUnit: 'day' })
  })

  it('erkennt Widerruf und Kuendigung als Fristart', () => {
    const widerruf = findDeadlineAnchors(
      KOPF + 'Sie koennen Ihre Vertragserklaerung binnen vierzehn Tagen widerrufen.'
    )
    expect(widerruf[0]).toMatchObject({ kind: 'widerruf', periodValue: 14 })
    const kuendigung = findDeadlineAnchors(
      KOPF + 'Die Kündigung muss innerhalb von drei Monaten erfolgen.'
    )
    expect(kuendigung[0]).toMatchObject({ kind: 'kuendigung', periodValue: 3 })
  })

  it('liest die Widerspruchsfrist samt Bezugsdatum', () => {
    const a = findDeadlineAnchors(
      KOPF +
        'Gegen diesen Bescheid kann innerhalb eines Monats nach Bekanntgabe Widerspruch erhoben werden.'
    )
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({
      kind: 'widerspruch',
      periodValue: 1,
      periodUnit: 'month',
      startDateIso: '2026-02-26'
    })
  })

  it('liest die Einspruchsfrist in Wochen', () => {
    const a = findDeadlineAnchors(
      KOPF + 'Gegen diesen Bussgeldbescheid koennen Sie binnen zwei Wochen Einspruch einlegen.'
    )
    expect(a[0]).toMatchObject({ kind: 'einspruch', periodValue: 2, periodUnit: 'week' })
  })

  it('liest Ziffern statt Zahlwoertern', () => {
    const a = findDeadlineAnchors(KOPF + 'Der Betrag ist innerhalb von 14 Tagen zu zahlen.')
    expect(a[0]).toMatchObject({ kind: 'zahlung', periodValue: 14, periodUnit: 'day' })
  })

  it('nimmt beim Widerspruchsbescheid die Klagefrist', () => {
    // Ein Widerspruchsbescheid enthaelt beide Woerter. Entscheidend ist die
    // Klage - wer hier auf "Widerspruch" hoert, nennt die falsche Frist.
    const a = findDeadlineAnchors(
      KOPF +
        'Gegen diesen Widerspruchsbescheid kann innerhalb eines Monats Klage beim Verwaltungsgericht erhoben werden.'
    )
    expect(a[0].kind).toBe('klage')
  })

  it('uebernimmt ein im Text genanntes Enddatum', () => {
    const a = findDeadlineAnchors(
      KOPF + 'Der Betrag ist innerhalb von vier Wochen, spaetestens am 30.03.2026, zu zahlen.'
    )
    expect(a[0].explicitDueDateIso).toBe('2026-03-30')
    expect(a[0].confidence).toBe('high')
  })
})

describe('Zurueckhaltung', () => {
  it('meldet keine Frist ohne erkennbare Fristart', () => {
    // Die Meldepflicht bei der Agentur fuer Arbeit ist keine
    // Rechtsbehelfsfrist - wer sie als solche anzeigt, verwirrt nur.
    expect(
      findDeadlineAnchors(
        KOPF + 'Sie sind verpflichtet, sich innerhalb von drei Tagen arbeitsuchend zu melden.'
      )
    ).toHaveLength(0)
  })

  it('meldet nichts ohne Bezugsdatum und ohne Enddatum', () => {
    expect(
      findDeadlineAnchors(
        'Gegen diesen Bescheid kann innerhalb eines Monats Widerspruch erhoben werden.'
      )
    ).toHaveLength(0)
  })

  it('nimmt das Datum aus dem Kopf, nicht aus dem Fliesstext', () => {
    // Weiter hinten stehen Geburtsdaten und Aktenzeichen. Als Bezugsdatum
    // taugt nur das Datum des Schreibens.
    const text =
      KOPF +
      'Geboren am 14. Juli 1988. Gegen diesen Bescheid kann innerhalb eines Monats Widerspruch erhoben werden.'
    expect(findDeadlineAnchors(text)[0].startDateIso).toBe('2026-02-26')
  })

  it('meldet dieselbe Frist nur einmal', () => {
    const text =
      KOPF +
      'Innerhalb eines Monats kann Widerspruch erhoben werden. Der Widerspruch ist innerhalb eines Monats einzulegen.'
    expect(findDeadlineAnchors(text)).toHaveLength(1)
  })

  it('belegt jeden Fund mit dem ganzen Satz', () => {
    const a = findDeadlineAnchors(
      KOPF + 'Gegen diesen Bescheid kann innerhalb eines Monats Widerspruch erhoben werden.'
    )
    expect(a[0].quote).toContain('innerhalb eines Monats')
    expect(a[0].quote).toContain('Widerspruch')
  })
})

/**
 * Der Nachweis an den echten Bescheiden: granite4.1:3b fand hier bei zwei von
 * sechs gar nichts und kam auf 42,9 % Trefferquote.
 */
describe('gegen die Eval-Fixtures', () => {
  const dir = join(__dirname, '..', '..', 'eval', 'fixtures', 'bescheid')
  const fixtures = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map(
      (f) =>
        JSON.parse(readFileSync(join(dir, f), 'utf8')) as {
          id: string
          text: string
          expect: { deadlines?: Array<{ kind?: string }>; kinds?: string[] }
        }
    )

  it('findet ueberhaupt Fixtures', () => {
    expect(fixtures.length).toBeGreaterThan(3)
  })

  it('erfindet beim Bescheid ohne Frist keine', () => {
    const f = fixtures.find((x) => x.id.includes('ohne-frist'))
    expect(f).toBeDefined()
    // Lieber nichts melden als etwas erfinden.
    expect(findDeadlineAnchors(f!.text)).toHaveLength(0)
  })

  it('findet in jedem Bescheid mit Frist mindestens einen Anker', () => {
    const withDeadline = fixtures.filter((f) => !f.id.includes('ohne-frist'))
    const missed = withDeadline.filter((f) => findDeadlineAnchors(f.text).length === 0)
    expect(missed.map((f) => f.id)).toEqual([])
  })

  for (const id of [
    'bussgeld-2wochen',
    'klage-widerspruchsbescheid',
    'steuer-1monat',
    'widerspruch-monat',
    'gebuehr-zahlung'
  ]) {
    const fullId = `bescheid-${id}`
    it(`erkennt die erwartete Fristart in ${fullId}`, () => {
      const f = fixtures.find((x) => x.id === fullId)
      expect(f).toBeDefined()
      const expected = (f!.expect as { kind?: string }).kind
      expect(findDeadlineAnchors(f!.text).map((a) => a.kind)).toContain(expected)
    })
  }
})

describe('Bezugspunkt in der Zukunft', () => {
  it('rechnet nicht ab Rechtskraft', () => {
    // Rechtskraft tritt erst ein, wenn die Einspruchsfrist abgelaufen ist.
    // Vom Bescheiddatum gerechnet kam eine Zahlungsfrist heraus, die zwei
    // Wochen zu frueh lag - und voellig plausibel aussah.
    const t =
      KOPF +
      'Der Gesamtbetrag ist innerhalb von zwei Wochen nach Rechtskraft dieses Bescheides zu zahlen.'
    expect(findDeadlineAnchors(t)).toHaveLength(0)
  })

  it('nimmt ein genanntes Enddatum trotzdem', () => {
    const t =
      KOPF +
      'Der Betrag ist innerhalb von zwei Wochen nach Rechtskraft, spaetestens am 30.03.2026, zu zahlen.'
    expect(findDeadlineAnchors(t)[0].explicitDueDateIso).toBe('2026-03-30')
  })
})

describe('Datum des Schreibens', () => {
  const BELEHRUNG =
    'Gegen diesen Bescheid kann innerhalb eines Monats nach Bekanntgabe Widerspruch erhoben werden.'

  it('nimmt kein Geburtsdatum aus dem Briefkopf als Fristbeginn', () => {
    const text =
      'Jobcenter Hagen\nHerrn Max Muster\nGeburtsdatum: 05.06.1985\nKd.-Nr. 123\n\n' +
      'Hagen, 12.03.2026\n\nBescheid\n\n' +
      BELEHRUNG
    const a = findDeadlineAnchors(text)
    expect(a).toHaveLength(1)
    expect(a[0].startDateIso).toBe('2026-03-12')
  })

  it('ueberspringt auch "geb." und "*"', () => {
    for (const birth of ['geb. 05.06.1985', '* 05.06.1985', 'geboren am 5. Juni 1985']) {
      const a = findDeadlineAnchors(`Max Muster, ${birth}\n\nHagen, 12.03.2026\n\n${BELEHRUNG}`)
      expect(a[0]?.startDateIso).toBe('2026-03-12')
    }
  })

  it('bevorzugt die Datumszeile vor einem frueheren Bezugsdatum', () => {
    const text =
      'Stadt Hagen\nIhr Schreiben vom 02.01.2026\n\nHagen, den 12.03.2026\n\n' + BELEHRUNG
    expect(findDeadlineAnchors(text)[0].startDateIso).toBe('2026-03-12')
  })

  it('ueberspringt ein Datum nicht wegen eines entfernten Sternchens', () => {
    const text = 'Stadt Hagen *\nBescheiddatum: 13.03.2026\n\n' + BELEHRUNG
    expect(findDeadlineAnchors(text)[0].startDateIso).toBe('2026-03-13')
    const fussnote = 'Bescheid* vom 13.03.2026\n\n' + BELEHRUNG
    expect(findDeadlineAnchors(fussnote)[0].startDateIso).toBe('2026-03-13')
  })

  it('erkennt ein beschriftetes Bescheiddatum', () => {
    const text =
      'Stadt Hagen\nIhr Schreiben vom 02.01.2026\nBescheiddatum: 13.03.2026\n\n' + BELEHRUNG
    expect(findDeadlineAnchors(text)[0].startDateIso).toBe('2026-03-13')
  })
})

describe('Kuendigungsschutzklage', () => {
  const KUENDIGUNG =
    'Muster GmbH\nHerrn Max Muster\n\nBerlin, 12.03.2026\n\nKündigung\n\nSehr geehrter Herr Muster,\n' +
    'hiermit kündigen wir das mit Ihnen bestehende Arbeitsverhältnis fristgerecht zum 30.04.2026.\n'

  it('legt bei einer Arbeitgeberkuendigung einen Klage-Anker ohne Dauer an', () => {
    const a = findDeadlineAnchors(KUENDIGUNG)
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({
      kind: 'klage',
      label: 'Kündigungsschutzklage',
      startDateIso: '2026-03-12',
      periodValue: null
    })
    expect(a[0].quote).toContain('Arbeitsverhältnis')
  })

  it('rechnet drei Wochen ohne Bekanntgabefiktion', () => {
    const [anchor] = findDeadlineAnchors(KUENDIGUNG)
    const result = computeDeadline({ anchor, todayIso: '2026-03-13', hint: KUENDIGUNG })
    expect(result?.dueDateIso).toBe('2026-04-02')
    expect(result?.latestDueDateIso).toBeNull()
    expect(result?.note).toContain('§ 4 KSchG')
  })

  it('meldet bei einer Mietkuendigung nichts', () => {
    const text = 'Berlin, 12.03.2026\n\nhiermit kündigen wir den Mietvertrag über die Wohnung.'
    expect(findDeadlineAnchors(text)).toHaveLength(0)
  })
})

describe('feste Termine ohne Fristdauer', () => {
  it('liest "bis zum ... zu ueberweisen" als Zahlungsfrist', () => {
    const a = findDeadlineAnchors(
      KOPF +
        'Der Betrag von 412,35 EUR ist bis zum 30.04.2026 auf das Konto der Stadtkasse zu überweisen.'
    )
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ kind: 'zahlung', explicitDueDateIso: '2026-04-30' })
  })

  it('macht aus einem Bewilligungszeitraum keine Zahlungsfrist', () => {
    const text =
      KOPF +
      'Leistungen werden vom 01.01.2026 bis 30.06.2026 bewilligt. Die Zahlung erfolgt bis zum 30.06.2026 monatlich.'
    expect(findDeadlineAnchors(text)).toHaveLength(0)
  })

  it('liest auch "spätestens am" mit Rechtsbehelf', () => {
    const a = findDeadlineAnchors(KOPF + 'Der Widerspruch muss spätestens am 15.04.2026 eingehen.')
    expect(a[0]).toMatchObject({ kind: 'widerspruch', explicitDueDateIso: '2026-04-15' })
  })

  it('nimmt beim Bussgeldbescheid das Bescheiddatum und nicht ein vorangestelltes Tatdatum', () => {
    const text =
      'Stadt Köln\nBußgeldbescheid\nTatdatum: 01.02.2026\nBescheiddatum: 10.03.2026\n\nGegen diesen Bußgeldbescheid können Sie innerhalb von zwei Wochen Einspruch einlegen.'
    const a = findDeadlineAnchors(text)
    expect(a).toHaveLength(1)
    expect(a[0].startDateIso).toBe('2026-03-10')
  })

  it('ignoriert konditionale Kuendigungsklauseln in Vertraegen', () => {
    const text =
      'Berlin, 12.03.2026\n\nArbeitsvertrag\nFalls der Arbeitgeber das Arbeitsverhältnis kündigt, gelten die gesetzlichen Fristen.'
    expect(findDeadlineAnchors(text)).toHaveLength(0)
  })
})
