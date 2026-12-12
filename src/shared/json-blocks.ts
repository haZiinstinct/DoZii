/**
 * Findet die JSON-Kandidaten in einer Modellantwort.
 *
 * Reihenfolge: eingezaeunte Bloecke zuerst, von hinten nach vorne, weil die
 * echte Antwort am Ende steht und weiter oben Beispiele im Prompt-Echo
 * stehen koennen. Erst danach nackte Top-Level-Objekte (ebenfalls von hinten).
 */

/** Die aeusserste geklammerte Struktur ab `start`, oder null. */
function balancedObjectEnd(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false

  for (let i = start; i < text.length; i++) {
    const ch = text[i]

    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      if (inString) escaped = true
      continue
    }
    if (ch === '"') {
      inString = !inString
      continue
    }
    if (inString) continue

    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/** Findet nur Top-Level-Objekte (ohne O(K^2)-Scan verschachtelter Unterobjekte). */
function collectTopLevelObjects(text: string): string[] {
  const objects: string[] = []
  let i = 0
  while (i < text.length) {
    const open = text.indexOf('{', i)
    if (open === -1) break
    const end = balancedObjectEnd(text, open)
    if (end !== -1) {
      if (end - open > 2) {
        objects.push(text.slice(open, end))
      }
      i = end
    } else {
      i = open + 1
    }
  }
  return objects
}

/** Lazy-Generator: eingezaeunte Bloecke zuerst, nackte Objekte nur bei Bedarf. */
function* iterateJsonCandidates(text: string): Generator<string> {
  const seen = new Set<string>()

  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)]
  for (let i = fenced.length - 1; i >= 0; i--) {
    const body = fenced[i][1].trim()
    if (body.startsWith('{') && !seen.has(body)) {
      seen.add(body)
      yield body
    }
  }

  const bare = collectTopLevelObjects(text)
  for (let i = bare.length - 1; i >= 0; i--) {
    const body = bare[i]
    if (!seen.has(body)) {
      seen.add(body)
      yield body
    }
  }
}

/**
 * Alle plausiblen JSON-Objekte aus einer Antwort, in der Reihenfolge, in der
 * sie geprueft werden sollen.
 */
export function jsonCandidates(text: string): string[] {
  return [...iterateJsonCandidates(text)]
}

/** Parst JSON und toleriert gelegentliche Trailing Commas kleiner Modelle. */
export function parseJsonLenient(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    try {
      const repaired = raw.replace(/,\s*([}\]])/g, '$1')
      if (repaired !== raw) {
        const parsed = JSON.parse(repaired)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      }
    } catch {
      /* kein gueltiges JSON */
    }
  }
  return null
}

/**
 * Erstes JSON-Objekt, das sich parsen laesst UND die Pruefung besteht.
 *
 * Die Pruefung ist noetig, weil Modelle gern Beispiel-JSON aus dem Prompt
 * mitzitieren - ohne sie nimmt der Parser das Beispiel statt der Antwort.
 */
export function findJson<T extends Record<string, unknown>>(
  text: string,
  isValid: (candidate: Record<string, unknown>) => boolean
): T | null {
  for (const raw of iterateJsonCandidates(text)) {
    const parsed = parseJsonLenient(raw)
    if (parsed && isValid(parsed)) return parsed as T
  }
  return null
}
