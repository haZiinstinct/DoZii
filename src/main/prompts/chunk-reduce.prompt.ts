import type { PromptPair } from './prompt-builder'
import { withLanguageDirective } from './language-directive'
import { createFence, type DocumentFence } from './document-fence'

/**
 * Map-Reduce fuer lange Dokumente.
 *
 * Passt ein Vertrag oder Bescheid auch mit vergroessertem Kontextfenster nicht
 * in einen Durchgang, wird er abschnittsweise analysiert. Dieser Prompt fuehrt
 * die Teilergebnisse zu EINEM Ergebnis im selben Format zusammen.
 *
 * Die Alternative waere Abschneiden - und genau am Ende eines Vertrags stehen
 * Kuendigungsfristen, Preisanpassung und Gerichtsstand.
 */

const COMMON_RULES_DE = `# HARTE REGELN

1. **KEINE NEUEN FAKTEN**: Du fasst ausschliesslich zusammen, was in den Teilergebnissen
   steht. Nichts ergaenzen, nichts ausschmuecken, nichts "sinnvoll vervollstaendigen".
2. **ZITATE BLEIBEN WOERTLICH**: Uebernimm Zitate exakt so, wie sie in den Teilergebnissen
   stehen. Kuerze sie nicht und formuliere sie nicht um.
3. **DUBLETTEN ZUSAMMENFASSEN**: Derselbe Befund aus zwei Abschnitten wird EIN Befund.
   Bei Widerspruechen zwischen Abschnitten nennst du beide Varianten statt eine zu waehlen.
4. **NICHTS WEGLASSEN**: Jeder inhaltliche Befund aus den Teilergebnissen muss im
   Gesamtergebnis auftauchen - es sei denn, er ist eine exakte Dublette.
5. **FORMAT EXAKT BEIBEHALTEN**: Die Ausgabe hat genau dieselbe Struktur wie ein einzelnes
   Teilergebnis. Kein Vorwort, kein Nachwort, keine Meta-Bemerkung ueber die Abschnitte.`

const COMMON_RULES_EN = `# HARD RULES

1. **NO NEW FACTS**: Synthesize ONLY what is stated in the partial results.
   Do not add, embellish, or invent missing details.
2. **KEEP QUOTES VERBATIM**: Copy quotes character-for-character from the partial results.
   Never shorten or paraphrase them.
3. **MERGE DUPLICATES**: The same finding from two sections becomes ONE finding.
   If sections contradict each other, state both variants instead of picking one.
4. **OMIT NOTHING**: Every substantive finding from the partial results must appear in
   the merged result unless it is an exact duplicate.
5. **KEEP FORMAT EXACT**: The output has the exact same structure as a single partial result.
   No intro, no outro, no meta-commentary about chunks or sections.`

const JSON_ENUM_OVERRIDE = `

# ENUM VALUES (OVERRIDES THE INSTRUCTION ABOVE)
For THIS task the "severity" field uses exactly "red", "yellow" or "green" - never "high", "medium" or "low".
"importance" uses "high", "medium", "low". "level" in overallRisk uses "low", "medium", "high".
These are data values, not prose: never translate them.`

/**
 * Die Teilergebnisse stammen vom Modell und enthalten Zitate aus dem Dokument -
 * also Text, dem nicht zu trauen ist. Deshalb ebenfalls hinter Markern.
 */
function joinParts(parts: string[], fence: DocumentFence, isGerman: boolean): string {
  return parts
    .map((part, index) =>
      isGerman
        ? `Teilergebnis ${index + 1} von ${parts.length}:\n${fence.wrap(part, `TEIL${index + 1}`)}`
        : `Partial result ${index + 1} of ${parts.length}:\n${fence.wrap(part, `PART${index + 1}`)}`
    )
    .join('\n\n')
}

/**
 * Reduce fuer Markdown-Modi (Einfach erklaert, Zusammenfassung).
 * `formatReminder` ist der Ausgabeformat-Block des jeweiligen Modus.
 */
export function buildMarkdownReducePrompt(
  parts: string[],
  language: string,
  formatReminder: string
): PromptPair {
  const isGerman = language === 'de'
  const system = isGerman
    ? `Du fuehrst Teilanalysen eines einzigen langen Dokuments zu einer einzigen Analyse zusammen.

${COMMON_RULES_DE}

# AUSGABEFORMAT

${formatReminder}`
    : `You merge partial analyses of a single long document into one unified analysis.

${COMMON_RULES_EN}

# OUTPUT FORMAT

${formatReminder}`

  const fence = createFence(...parts)
  const user = isGerman
    ? `Hier sind die Teilergebnisse desselben Dokuments. Fasse sie zu EINER Analyse im vorgegebenen Format zusammen:\n\n${joinParts(parts, fence, true)}`
    : `Here are the partial results of the same document. Merge them into ONE analysis in the required format:\n\n${joinParts(parts, fence, false)}`

  return {
    system: `${withLanguageDirective(system, language)}\n\n${fence.rule(isGerman ? 'de' : 'en')}`,
    user
  }
}

/**
 * Reduce fuer JSON-Modi (Vertrags-Check). Die Listenfelder werden vereinigt,
 * die Gesamtbewertung neu gebildet.
 */
export function buildJsonReducePrompt(parts: string[], language: string): PromptPair {
  const isGerman = language === 'de'
  const system = isGerman
    ? `Du fuehrst JSON-Teilergebnisse eines einzigen langen Vertrags zu einem JSON zusammen.

${COMMON_RULES_DE}

# ZUSAMMENFUEHRUNG IM DETAIL

- \`clauses\`, \`keyTerms\`, \`parties\`, \`missingClauses\`: Listen vereinigen, Dubletten
  entfernen (gleiche Klausel = gleiches Zitat oder gleicher Titel).
- \`missingClauses\`: Ein Element gilt nur dann als fehlend, wenn es in KEINEM Teilergebnis
  vorhanden war. Taucht es in einem Abschnitt als \`clause\` auf, wird es aus
  \`missingClauses\` gestrichen - der Abschnitt hatte es schlicht nicht gesehen.
- \`overallRisk\`: aus der Gesamtheit neu bestimmen. Die hoechste Einzelstufe gewinnt
  (eine rote Klausel irgendwo im Vertrag macht den ganzen Vertrag riskant).
- \`notAContract\`: nur \`true\`, wenn ALLE Teilergebnisse das sagen.
- \`documentType\`: der am haeufigsten genannte Wert.
- \`summary\`: neu schreiben, bezogen auf den gesamten Vertrag.

# AUSGABE

Antworte AUSSCHLIESSLICH mit einem einzigen \`\`\`json-Block im exakt selben Schema wie die
Teilergebnisse. Kein Text davor oder danach.`
    : `You merge partial JSON results of a single long contract into one unified JSON object.

${COMMON_RULES_EN}

# MERGING DETAILS

- \`clauses\`, \`keyTerms\`, \`parties\`, \`missingClauses\`: union the lists and remove duplicates
  (same clause = same quote or same title).
- \`missingClauses\`: an item is only missing if it appeared in NONE of the partial results.
  If it appears as a \`clause\` in any section, remove it from \`missingClauses\`.
- \`overallRisk\`: re-evaluate across the whole contract. The highest severity wins
  (any red clause anywhere makes overallRisk "high").
- \`notAContract\`: \`true\` only if ALL partial results say \`true\`.
- \`documentType\`: the most frequently reported value.
- \`summary\`: rewrite to cover the entire contract.

# OUTPUT

Answer EXCLUSIVELY with a single \`\`\`json block using the exact same schema as the partial
results. No text before or after.`

  const fence = createFence(...parts)
  const user = isGerman
    ? `Teilergebnisse desselben Vertrags:\n\n${joinParts(parts, fence, true)}`
    : `Partial results of the same contract:\n\n${joinParts(parts, fence, false)}`

  const withDirective = withLanguageDirective(system, language)
  const enumOverride = language === 'de' || language === 'en' ? '' : JSON_ENUM_OVERRIDE

  return {
    system: `${withDirective}${enumOverride}\n\n${fence.rule(isGerman ? 'de' : 'en')}`,
    user
  }
}
