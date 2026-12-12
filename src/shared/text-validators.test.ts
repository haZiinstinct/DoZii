import { describe, it, expect } from 'vitest'
import { checkPrintability, isLikelyGarbled } from './text-validators'

describe('text-validators', () => {
  it('akzeptiert alle unterstuetzten Schriftsysteme (DE, RU, AR, JA, ZH, PL, TR)', () => {
    const samples = [
      'Sehr geehrte Damen und Herren, die Rückzahlung beträgt 412,50 € gemäß § 31 SGB II.',
      'Уважаемые господа, настоящим уведомляем вас о расторжении договора аренды.',
      'السادة المحترمون، يرجى مراجعة القرار الإداري الصادر بتاريخ ١٢ مارس ٢٠٢٦.',
      '拝啓　平素は格別のご高配を賜り厚く御礼申し上げます。契約金額は50,000円です。',
      '尊敬的客户，您好：请于2026年4月15日前确认合同条款并签署附件。',
      'Szanowni Państwo, uprzejmie informujemy o zmianie warunków umowy najmu.',
      'Sayın Müşterimiz, sözleşme kapsamındaki ödeme tarihi 15.04.2026 olarak güncellenmiştir.'
    ]
    for (const sample of samples) {
      expect(checkPrintability(sample).ok, sample).toBe(true)
      expect(isLikelyGarbled(sample), sample).toBe(false)
    }
  })

  it('erkennt Binaermuell, Steuerzeichen, U+FFFD und Private-Use-Area-Schriftfehler', () => {
    expect(checkPrintability('').ok).toBe(false)
    expect(checkPrintability('ABC\x00\x01\x02\x03\x04\x05\x06\x07\x7f').ok).toBe(false)
    expect(checkPrintability('\uFFFD'.repeat(20) + 'ok').ok).toBe(false)
    expect(checkPrintability('\uE001\uE002\uE003\uE004\uE005\uE006'.repeat(5)).ok).toBe(false)
    expect(isLikelyGarbled('\uE001\uE002\uE003\uE004'.repeat(10))).toBe(true)
  })
})
