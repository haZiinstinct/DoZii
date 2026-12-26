import type { TFunction } from 'i18next'
import { holidayNameFor, parseIsoDate } from '@shared/german-holidays'
import type { DeadlineNotePart } from '@shared/types'

/** "Samstag, 15. März 2025" in der Oberflaechensprache, Teile lokal gesetzt (kein UTC-Versatz). */
function formatFullDate(iso: string, locale: string): string {
  const parts = parseIsoDate(iso)
  if (!parts) return iso
  return new Intl.DateTimeFormat(locale, { dateStyle: 'full' }).format(
    new Date(parts.year, parts.month - 1, parts.day)
  )
}

function formatPart(part: DeadlineNotePart, t: TFunction, locale: string): string {
  switch (part.code) {
    case 'rulePeriod':
      return t('deadlines.note.rulePeriod', {
        period: new Intl.NumberFormat(locale, {
          style: 'unit',
          unit: part.unit,
          unitDisplay: 'long'
        }).format(part.value),
        basis: part.basis
      })
    case 'shifted': {
      // Feiertagsnamen bleiben deutsch - es sind die Feiertage in Deutschland.
      const holiday = holidayNameFor(part.fromIso)
      const from = formatFullDate(part.fromIso, locale)
      return t('deadlines.note.shifted', {
        from: holiday ? `${from} (${holiday})` : from,
        to: formatFullDate(part.toIso, locale)
      })
    }
    case 'postal':
      return t('deadlines.note.postal', { date: formatFullDate(part.latestIso, locale) })
    default:
      return t(`deadlines.note.${part.code}`)
  }
}

/** Fristbegruendung in der Oberflaechensprache. */
export function formatDeadlineNote(
  parts: DeadlineNotePart[],
  t: TFunction,
  locale: string
): string {
  return parts.map((part) => formatPart(part, t, locale)).join(' ')
}
