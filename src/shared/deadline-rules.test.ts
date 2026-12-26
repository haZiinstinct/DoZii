import { describe, it, expect } from 'vitest'
import { defaultRuleFor, isEmploymentContext } from './deadline-rules'

describe('defaultRuleFor', () => {
  it('Widerspruch: ein Monat, auch wenn das Dokument eine fehlende Belehrung erwaehnt', () => {
    const rule = defaultRuleFor(
      'widerspruch',
      'Dieser Bescheid ergeht ohne Rechtsbehelfsbelehrung.'
    )
    expect(rule).toMatchObject({ periodValue: 1, periodUnit: 'month' })
  })

  it('Widerspruch beim Bussgeldbescheid: zwei Wochen wie beim Einspruch', () => {
    // Das Modell verwechselt Widerspruch und Einspruch - ein Monat waere zu lang.
    expect(defaultRuleFor('widerspruch', 'Bußgeldbescheid der Stadt Goslar')).toMatchObject({
      periodValue: 2,
      periodUnit: 'week',
      legalBasis: '§ 67 Abs. 1 OWiG',
      notePart: { code: 'fineNotice' }
    })
  })

  it('Widerspruch: ein Hinweis auf Ordnungswidrigkeiten allein verkuerzt die Frist nicht', () => {
    expect(
      defaultRuleFor('widerspruch', 'Verstöße können als Ordnungswidrigkeit geahndet werden.')
    ).toMatchObject({ periodValue: 1, periodUnit: 'month' })
  })

  it('Klage im Verwaltungsrecht: ein Monat', () => {
    expect(defaultRuleFor('klage', 'Widerspruchsbescheid der Stadt Hagen')).toMatchObject({
      periodValue: 1,
      periodUnit: 'month',
      legalBasis: '§ 74 Abs. 1 VwGO'
    })
  })

  it('Klage gegen eine Arbeitgeberkuendigung: drei Wochen nach § 4 KSchG', () => {
    const rule = defaultRuleFor('klage', 'hiermit kündigen wir das Arbeitsverhältnis fristgerecht')
    expect(rule).toMatchObject({ periodValue: 3, periodUnit: 'week', legalBasis: '§ 4 KSchG' })
    expect(rule?.note).toContain('Arbeitsgericht')
  })

  it('Kuendigung, Zahlung, Mitwirkung: kein Regelwert', () => {
    expect(defaultRuleFor('kuendigung')).toBeNull()
    expect(defaultRuleFor('zahlung')).toBeNull()
    expect(defaultRuleFor('mitwirkung')).toBeNull()
  })
})

describe('isEmploymentContext', () => {
  it('erkennt Arbeitsrecht auch mit Umlauten', () => {
    expect(isEmploymentContext('Ihr Arbeitsverhältnis')).toBe(true)
    expect(isEmploymentContext('Steuerbescheid 2025')).toBe(false)
    expect(isEmploymentContext(undefined)).toBe(false)
  })

  it('stuft Steuer- oder Jobcenter-Bescheide trotz Erwaehnung von "Arbeitgeber" nicht als Arbeitsrecht ein', () => {
    const steuer =
      'Finanzamt Berlin\nEinkommensteuerbescheid 2025\nVom Arbeitgeber übermittelte Lohnsteuerbescheinigung.'
    expect(isEmploymentContext(steuer)).toBe(false)
    const jobcenter =
      'Jobcenter Köln\nBescheid über Bürgergeld\nBitte legen Sie die Einkommensbescheinigung Ihres Arbeitgebers vor.'
    expect(isEmploymentContext(jobcenter)).toBe(false)
  })

  it('priorisiert Steuerbescheid-Einspruch (1 Monat) gegenueber beilaeufigem Ordnungswidrigkeits-Hinweis', () => {
    const text =
      'Finanzamt Musterstadt\nEinkommensteuerbescheid 2025\nGegen diesen Bescheid können Sie Einspruch einlegen. Hinweis: Falschangaben können als Ordnungswidrigkeit geahndet werden.'
    expect(defaultRuleFor('einspruch', text)).toMatchObject({
      periodValue: 1,
      periodUnit: 'month'
    })
  })
})
