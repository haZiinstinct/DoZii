import { describe, it, expect } from 'vitest'
import i18n from '@/i18n'
import { LANGUAGE_CODES } from '@shared/languages'
import type { DeadlineNotePart } from '@shared/types'
import { formatDeadlineNote } from './deadline-note'

const ALL_PARTS: DeadlineNotePart[] = [
  { code: 'rulePeriod', value: 2, unit: 'week', basis: '§ 67 Abs. 1 OWiG' },
  { code: 'assumedFine' },
  { code: 'fineNotice' },
  { code: 'dismissal' },
  { code: 'notShifted' },
  { code: 'shifted', fromIso: '2025-04-21', toIso: '2025-04-22' },
  { code: 'postal', latestIso: '2026-04-07' }
]

const format = (parts: DeadlineNotePart[], lng: string): string =>
  formatDeadlineNote(parts, i18n.getFixedT(lng), lng)

describe('formatDeadlineNote', () => {
  for (const lng of LANGUAGE_CODES) {
    it(`${lng}: jeder Baustein hat einen vollstaendigen Satz`, () => {
      for (const part of ALL_PARTS) {
        const text = format([part], lng)
        expect(text).not.toContain('deadlines.note')
        expect(text).not.toContain('{{')
        expect(text.length).toBeGreaterThan(15)
      }
    })
  }

  it('nennt Wochentag, Feiertag und Zieltag in der Oberflaechensprache', () => {
    const text = format([ALL_PARTS[5]], 'en')
    expect(text).toContain('Monday')
    expect(text).toContain('Ostermontag')
    expect(text).toContain('Tuesday')
  })

  it('schreibt die Dauer in der richtigen Mehrzahl', () => {
    expect(format([ALL_PARTS[0]], 'ru')).toContain('2 недели (§ 67 Abs. 1 OWiG)')
    expect(
      format([{ code: 'rulePeriod', value: 1, unit: 'month', basis: '§ 74 Abs. 1 VwGO' }], 'de')
    ).toContain('1 Monat (§ 74 Abs. 1 VwGO)')
  })
})
