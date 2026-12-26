/**
 * Der Modellkatalog - EINE Quelle fuer alles, was DoZii ueber Modelle weiss.
 *
 * Vorher stand dieselbe Information an vier Stellen: die Auswahlliste in den
 * Einstellungen, die Empfehlung je Hardware-Stufe, die Groessen fuer die
 * VRAM-Rechnung und die Liste der Modelle, die fuer die schweren Modi zu
 * klein sind. Jede Katalog-Aenderung musste man an allen vier Stellen
 * nachziehen - und eine zu vergessen faellt erst dem Nutzer auf.
 *
 * Auswahlkriterien fuer diesen Katalog:
 * 1. Es muss auf Rechnern laufen, die Leute wirklich haben. Kein Modell, das
 *    eine Karte mit 24 GB braucht.
 * 2. Es muss DEUTSCH koennen - die Dokumente sind deutsch.
 * 3. Es muss striktes JSON liefern. Zeugnis-Decoder und Vertrags-Check
 *    stehen und fallen damit; ein Modell, das hier ausfranst, faellt in der
 *    Oberflaeche auf rohes Markdown zurueck.
 * 4. Grosser Kontext hilft: lange Vertraege muessen sonst in Abschnitte
 *    zerlegt werden, was Qualitaet kostet.
 *
 * Die mittlere Stufe war lange leer: vier 8B-Modelle verloren gegen das halb
 * so grosse qwen3:4b. gemma4:e4b-it-qat ist das erste Modell dieser Groesse,
 * das es schlaegt - aber nur mit eingeschaltetem Denkmodus (siehe `think`).
 * Die Messung steht in docs/MODELLWAHL.md.
 */

import type { HardwareProfile } from './types'
import { VRAM_HEADROOM_GB, type ProfileModelSizes } from './hardware-profile'

export interface CatalogModel {
  /** Ollama-Tag, exakt so wie bei `ollama pull`. */
  name: string
  displayName: string
  /** Downloadgroesse in GB (Q4), gerundet. */
  sizeGb: number
  /** Kontextfenster in Tausend Tokens. */
  contextK: number
  /**
   * Taugt das Modell fuer die schweren Modi (Arbeitszeugnis, Vertrags-Check)?
   * Die verlangen striktes JSON nach einem sehr langen Systemprompt. Modelle
   * ohne dieses Haekchen werden nicht blockiert - der Nutzer bekommt aber
   * eine Warnung, bevor er sich auf eine Note verlaesst.
   */
  heavyModeCapable: boolean
  /**
   * Laeuft das Modell in vertretbarer Zeit auch ohne Grafikkarte? Entscheidet
   * ueber die Einordnung in der Auswahlliste (Reiter CPU / GPU).
   */
  cpuFriendly: boolean
  /**
   * Braucht das Modell den Denkmodus fuer Fristen, Zeugnis und Vertrag?
   * gemma4:e4b-it-qat findet ohne ihn 2 von 21 Fristen, mit ihm 18.
   */
  think?: boolean
  /** Fuer welche Hardware-Stufe dieses Modell die Empfehlung ist. */
  recommendedFor?: HardwareProfile
}

/**
 * Die Beschreibungstexte stehen bewusst NICHT hier, sondern unter
 * `settings.strengths.<tag>` in den Uebersetzungen - sie muessen in neun
 * Sprachen vorliegen. Hier stehen nur Fakten.
 */

/**
 * Wie viel Arbeitsspeicher der reine CPU-Betrieb braucht: Modell plus
 * Kontext plus Betriebssystem. Grob Modellgroesse mal zwei, mindestens 8 GB -
 * auf weniger wird es zaeh, egal wie klein das Modell ist.
 */
export function minRamGb(model: CatalogModel): number {
  return Math.max(8, Math.ceil(model.sizeGb * 2))
}

/** Ab wie viel VRAM das Modell vollstaendig auf der Grafikkarte laeuft. */
export function minVramGb(model: CatalogModel): number {
  return Math.ceil(model.sizeGb + VRAM_HEADROOM_GB)
}

export function findModel(name: string): CatalogModel | undefined {
  return MODEL_CATALOG.find((m) => m.name === name)
}

/**
 * Ist dieses Modell fuer Zeugnis-Decoder und Vertrags-Check geeignet?
 * Unbekannte Modelle (der Nutzer darf jedes installierte waehlen) gelten als
 * geeignet - wer bewusst etwas anderes waehlt, bekommt keine Bevormundung.
 */
export function isHeavyModeCapable(name: string): boolean {
  const model = findModel(name)
  return model ? model.heavyModeCapable : true
}

/** Unbekannte Modelle laufen ohne Denkmodus - nicht jedes unterstuetzt ihn. */
export function needsThinking(name: string): boolean {
  return findModel(name)?.think ?? false
}

/**
 * Groesse des empfohlenen Modells je Stufe - Grundlage der Hardware-Einstufung.
 *
 * Stufen ohne hinterlegtes Modell bekommen Unendlich, sind also unerreichbar.
 * Das ist wichtig: mit einem kleinen Ersatzwert wuerde eine leere Stufe jede
 * Grafikkarte abfangen, weil die Einstufung von oben nach unten prueft - und
 * dann bekaeme ein 24-GB-Rechner das kleinste Modell empfohlen. DoZii fuehrt
 * bewusst keine Stufe fuer Riesenmodelle; "power" ist deshalb leer.
 */
export function profileModelSizes(): ProfileModelSizes {
  const sizes = {} as ProfileModelSizes
  for (const profile of ['minimal', 'light', 'medium', 'strong', 'power'] as HardwareProfile[]) {
    const match = MODEL_CATALOG.find((m) => m.recommendedFor === profile)
    sizes[profile] = match ? match.sizeGb : Number.POSITIVE_INFINITY
  }
  return sizes
}

export function modelForProfile(profile: HardwareProfile): string {
  const match = MODEL_CATALOG.find((m) => m.recommendedFor === profile)
  return match ? match.name : DEFAULT_MODEL
}

/**
 * Der Boden des Katalogs, und zugleich der Rueckfall, wenn zu einer Stufe
 * nichts hinterlegt ist.
 *
 * Bewusst ein Modell, das ALLE Modi kann: ein schwacher Rechner soll
 * langsamer sein, nicht schlechter. Gemessen an denselben Zeugnissen,
 * Vertraegen und Bescheiden:
 *
 *                    Note        Halluzination   Fristen
 *   granite4.1:3b    1,17 · 4/6  31 %            42,9 %
 *   qwen3:4b         0,33 · 6/6  10 %            100 %
 *
 * Auf der CPU ist granite4.1:3b 12 Prozent schneller (11,9 gegen 10,6
 * Token/s im Kurztest) und 0,4 GB kleiner. Ein echtes Zeugnis dauert mit
 * qwen3:4b gemessen 24 Minuten; 12 Prozent davon sind knapp drei Minuten.
 * Dafuer eine Notenstufe und jede zweite Frist - keine Nische, sondern eine
 * Falle fuer den, der es waehlt. Deshalb ist es gar nicht mehr im Katalog.
 *
 * qwen3:4b erkennt ausserdem, wie sonst nur gemma4:12b, ein
 * Kuendigungsschreiben als Nicht-Zeugnis, statt ihm eine Note zu geben.
 */
export const DEFAULT_MODEL = 'qwen3:4b'

export const MODEL_CATALOG: readonly CatalogModel[] = [
  {
    name: 'gemma4:12b',
    displayName: 'Gemma 4 (12B)',
    sizeGb: 7.6,
    contextK: 256,
    heavyModeCapable: true,
    cpuFriendly: false,
    recommendedFor: 'strong'
  },
  {
    // Die mittlere Stufe, fuer Karten mit 8 GB.
    name: 'gemma4:e4b-it-qat',
    displayName: 'Gemma 4 (E4B)',
    sizeGb: 6.1,
    contextK: 128,
    heavyModeCapable: true,
    cpuFriendly: false,
    think: true,
    recommendedFor: 'medium'
  },
  {
    // Der Boden. Bestes kleines Modell im Test und bei den Fristen sogar das
    // beste ueberhaupt (100 % Precision und Recall).
    name: 'qwen3:4b',
    displayName: 'Qwen 3 (4B)',
    sizeGb: 2.5,
    contextK: 256,
    heavyModeCapable: true,
    cpuFriendly: true,
    recommendedFor: 'light'
  },
  {
    /*
     * Waehlbar, aber bewusst NICHT empfohlen.
     *
     * Bei Noten und Klauseln ist es das zweitbeste Modell im Feld - bei den
     * Fristen faellt es dagegen ab:
     *
     *              Zeugnis       Vertraege      Fristen (Recall)
     *   qwen3:4b   0,33 - 6/6    57,1 % - 3/4   100 %
     *   qwen3:8b   0,17 - 6/6    85,7 % - 4/4   71,4 %
     *
     * Zwei von sieben Fristen nicht zu finden waere als Voreinstellung nicht
     * zu verantworten: eine verpasste Klagefrist laesst sich nicht
     * nachholen, eine uebersehene Vertragsklausel dagegen meist noch
     * verhandeln oder anfechten. Es benotet ausserdem ein
     * Kuendigungsschreiben als Zeugnis, was qwen3:4b korrekt ablehnt.
     *
     * Wer weiss, dass er vor allem Vertraege prueft, kann es bewusst
     * waehlen - deshalb steht es in der Liste.
     */
    name: 'qwen3:8b',
    displayName: 'Qwen 3 (8B)',
    sizeGb: 4.9,
    contextK: 256,
    heavyModeCapable: true,
    cpuFriendly: false
  }
]
