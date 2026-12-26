import { describe, it, expect } from 'vitest'
import { determineProfile, fitsInVram, usableVramGb, VRAM_HEADROOM_GB } from './hardware-profile'
import { modelForProfile, needsThinking, profileModelSizes } from './model-catalog'

// Die echten Groessen aus dem Katalog - geprueft wird das, was die App
// benutzt, nicht erfundene Zahlen.
const SIZES = profileModelSizes()

describe('determineProfile mit GPU', () => {
  it('nimmt die hoechste Stufe, deren Modell noch in den Speicher passt', () => {
    expect(determineProfile({ ramGb: 32, vramGb: 10 }, SIZES)).toBe('strong')
    // 8 GB tragen gemma4:12b nicht (7,6 + 1,5 Puffer), gemma4:e4b-it-qat
    // dagegen schon (6,1 + 1,5). Echte 8-GB-Karten melden etwas weniger.
    expect(determineProfile({ ramGb: 32, vramGb: 8188 / 1024 }, SIZES)).toBe('medium')
    expect(determineProfile({ ramGb: 32, vramGb: 6 }, SIZES)).toBe('light')
    expect(determineProfile({ ramGb: 32, vramGb: 4 }, SIZES)).toBe('light')
  })

  it('eine Karte, die kein Modell traegt, faellt auf den RAM zurueck', () => {
    // 2,5 GB VRAM reichen samt Puffer fuer kein einziges Modell.
    expect(determineProfile({ ramGb: 32, vramGb: 2.5 }, SIZES)).toBe('light')
    expect(determineProfile({ ramGb: 6, vramGb: 2.5 }, SIZES)).toBe('minimal')
  })

  it('auch die unterste Stufe bekommt ein Modell, das alles kann', () => {
    // Der Boden ist bewusst nicht das kleinste Modell: granite4.1:3b ist
    // 0,4 GB kleiner und gleich schnell, fand aber bei zwei von sechs
    // Bescheiden gar keine Frist. Langsamer ja, schlechter nein.
    expect(modelForProfile('minimal')).toBe('qwen3:4b')
  })

  it('die mittlere Stufe empfiehlt gemma4:e4b-it-qat, mit Denkmodus', () => {
    // Ohne Denkmodus verfehlt das Modell fast jede Frist.
    expect(modelForProfile('medium')).toBe('gemma4:e4b-it-qat')
    expect(needsThinking('gemma4:e4b-it-qat')).toBe(true)
    expect(needsThinking('qwen3:4b')).toBe(false)
    expect(needsThinking('unbekannt:7b')).toBe(false)
  })

  it('eine leere Stufe faengt nicht alles ab', () => {
    // DoZii fuehrt bewusst kein Riesenmodell. Bekaeme die leere Stufe "power"
    // einen kleinen Ersatzwert, wuerde sie jede Karte abfangen - und ein
    // 24-GB-Rechner bekaeme das KLEINSTE Modell empfohlen.
    expect(SIZES.power).toBe(Number.POSITIVE_INFINITY)
    expect(determineProfile({ ramGb: 64, vramGb: 24 }, SIZES)).toBe('strong')
    expect(modelForProfile(determineProfile({ ramGb: 64, vramGb: 24 }, SIZES))).toBe('gemma4:12b')
  })

  it('das VRAM schlaegt den Arbeitsspeicher', () => {
    // 8 GB RAM, aber eine grosse Karte: das Modell laeuft auf der Karte.
    expect(determineProfile({ ramGb: 8, vramGb: 16 }, SIZES)).toBe('strong')
  })

  it('rechnet den Puffer fuer Kontext und Bildausgabe ab', () => {
    const needed = SIZES.strong + VRAM_HEADROOM_GB
    expect(determineProfile({ ramGb: 4, vramGb: needed }, SIZES)).toBe('strong')
    expect(determineProfile({ ramGb: 4, vramGb: needed - 0.1 }, SIZES)).toBe('medium')
  })

  it('eine zu kleine GPU faellt auf die RAM-Einstufung zurueck', () => {
    // 1 GB VRAM traegt nicht einmal das kleinste Modell samt Puffer.
    expect(determineProfile({ ramGb: 32, vramGb: 1 }, SIZES)).toBe('light')
    expect(determineProfile({ ramGb: 8, vramGb: 1 }, SIZES)).toBe('light')
  })
})

describe('determineProfile ohne GPU', () => {
  it('empfiehlt auch bei viel RAM hoechstens die leichte Stufe', () => {
    // Gemessen: ein echtes Arbeitszeugnis durch das leichte Modell braucht
    // auf der CPU 24 Minuten (5,4 Token/s Ausgabe). Das 8B ist im Kurztest
    // noch einmal halb so schnell. Viel RAM macht ein grosses Modell ladbar,
    // nicht benutzbar - vorher bekam genau dieser Rechner das 8B empfohlen.
    expect(determineProfile({ ramGb: 64, vramGb: 0 }, SIZES)).toBe('light')
    expect(determineProfile({ ramGb: 128, vramGb: 0 }, SIZES)).toBe('light')
  })

  it('stuft kleinere Rechner nach RAM ein', () => {
    expect(determineProfile({ ramGb: 16, vramGb: 0 }, SIZES)).toBe('light')
    expect(determineProfile({ ramGb: 8, vramGb: 0 }, SIZES)).toBe('light')
    expect(determineProfile({ ramGb: 4, vramGb: 0 }, SIZES)).toBe('minimal')
  })
})

describe('jede erreichbare Stufe hat ein Modell', () => {
  it('liefert fuer jede Stufe einen Ollama-Tag', () => {
    for (const profile of ['minimal', 'light', 'medium', 'strong'] as const) {
      // Leere Stufen fallen auf DEFAULT_MODEL zurueck - auch das muss ein
      // gueltiger Tag sein.
      expect(modelForProfile(profile)).toMatch(/^[a-z0-9.]+:[a-z0-9.-]+$/)
    }
  })
})

describe('fitsInVram', () => {
  it('beruecksichtigt den Puffer', () => {
    expect(fitsInVram(4.7, 8)).toBe(true)
    expect(fitsInVram(14, 12)).toBe(false)
    expect(fitsInVram(4.7, 4.7 + VRAM_HEADROOM_GB)).toBe(true)
  })

  it('ohne GPU passt nichts', () => {
    expect(fitsInVram(1, 0)).toBe(false)
  })
})

describe('usableVramGb', () => {
  it('zaehlt NVIDIA und AMD', () => {
    expect(usableVramGb({ name: 'RTX 4070', vramMb: 12288, vendor: 'nvidia' })).toBeCloseTo(12)
    expect(usableVramGb({ name: 'RX 7800', vramMb: 16384, vendor: 'amd' })).toBeCloseTo(16)
  })

  it('zaehlt eine Intel-iGPU nicht mit', () => {
    // Der eigentliche Grund fuer diese Funktion: die Windows-Registry meldet
    // fuer Intel-Grafik den geteilten Arbeitsspeicher. Aus 32 GB RAM wurden so
    // "16 GB VRAM" - und der Buero-Laptop bekam das groesste Modell empfohlen.
    const igpu = { name: 'Intel(R) Iris(R) Xe Graphics', vramMb: 16384, vendor: 'intel' } as const
    expect(usableVramGb(igpu)).toBe(0)
    expect(determineProfile({ ramGb: 32, vramGb: usableVramGb(igpu) }, SIZES)).toBe('light')
  })

  it('zaehlt unerkannte Adapter nicht mit', () => {
    expect(usableVramGb({ name: 'Microsoft Basic Display', vramMb: 8192, vendor: 'unknown' })).toBe(
      0
    )
  })

  it('haelt kaputten Werkzeugausgaben stand', () => {
    expect(usableVramGb(null)).toBe(0)
    expect(usableVramGb({ name: 'x', vramMb: Number.NaN, vendor: 'nvidia' })).toBe(0)
    expect(usableVramGb({ name: 'x', vramMb: -1, vendor: 'nvidia' })).toBe(0)
  })

  it('zaehlt AMD-Ryzen-APUs aus der Windows-Registry nicht als diskretes VRAM, Apple Silicon aber schon', () => {
    expect(
      usableVramGb({
        name: 'AMD Radeon(TM) Graphics',
        vramMb: 16384,
        vendor: 'amd',
        detectedVia: 'windows-registry'
      })
    ).toBe(0)
    expect(
      usableVramGb({
        name: 'Apple M3 Pro',
        vramMb: 24576,
        vendor: 'apple',
        detectedVia: 'apple-silicon'
      })
    ).toBeCloseTo(24)
  })
})
