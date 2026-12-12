import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { useSearchParams, useNavigate } from 'react-router-dom'
import {
  FileSearch,
  ArrowLeft,
  Loader2,
  Send,
  CheckCircle2,
  AlertCircle,
  Square,
  CircleSlash,
  Volume2,
  VolumeX,
  ScanText,
  PenLine,
  Wand2
} from 'lucide-react'
import type {
  AnalysisExtra,
  AnalysisMode,
  AnalysisNotice,
  AnalysisPhaseEvent,
  AnalysisRunResult,
  DoziiDocument,
  LetterKind
} from '@shared/types'
import { MarkdownView } from '@/components/analysis/MarkdownView'
import { GrammarResults } from '@/components/analysis/GrammarResults'
import { FormulationSuggestions } from '@/components/analysis/FormulationSuggestions'
import { ArbeitszeugnisDecoder } from '@/components/analysis/ArbeitszeugnisDecoder'
import { SummaryView } from '@/components/analysis/SummaryView'
import { PlainLanguageView } from '@/components/analysis/PlainLanguageView'
import { ContractCheck } from '@/components/analysis/ContractCheck'
import { LetterView } from '@/components/analysis/LetterView'
import { LetterKindPicker } from '@/components/analysis/LetterKindPicker'
import { HighlightedDocument } from '@/components/analysis/HighlightedDocument'
import { ChatInput, ChatThread } from '@/components/analysis/AnalysisChat'
import { ExportMenu } from '@/components/analysis/ExportMenu'
import { useAnalysisChat } from '@/hooks/useAnalysisChat'
import { useStreamingInvocation } from '@/hooks/useStreamingInvocation'
import { useSpeech } from '@/hooks/useSpeech'
import {
  parseGrammar,
  parseFormulation,
  parseSummary,
  parseArbeitszeugnis,
  stripTrailingJsonBlock
} from '@/lib/parse-analysis'
import { parsePlainLanguage } from '@/lib/parse-plain-language'
import { parseContractCheck } from '@/lib/parse-contract'
import { parseLetter } from '@/lib/parse-letter'
import type { HighlightQuery } from '@/lib/highlight'
import { scanKlauseln } from '@shared/klausel-radar'
import { stripThinking } from '@shared/strip-thinking'
import { DEFAULT_MODEL, isHeavyModeCapable } from '@shared/model-catalog'
import { DiagnosticReportCard } from '@/components/DiagnosticReportCard'
import { useTranslation } from 'react-i18next'
import { logRejection } from '@/lib/log-rejection'
import { useSettings } from '@/stores/SettingsProvider'

// ============================================================================
// State machine: discriminated union prevents invalid boolean combinations
// ============================================================================

type AnalysisState =
  | { kind: 'idle' }
  | { kind: 'streaming'; text: string; phase: AnalysisPhaseEvent }
  | { kind: 'done'; text: string; result: AnalysisRunResult | null }
  | { kind: 'aborted'; text: string }
  | { kind: 'error'; message: string; partial: string }

/** Modi, deren JSON-Ergebnis Zitate enthaelt - dort lohnt der Blick ins Original. */
const EVIDENCE_MODES: ReadonlySet<AnalysisMode> = new Set<AnalysisMode>([
  'arbeitszeugnis',
  'contract'
])

/**
 * Menschlich lesbarer Fortschritt - bei langen Dokumenten laeuft das minutenlang,
 * und "Analysiere..." ohne Zaehler fuehlt sich dann wie ein Haenger an.
 * Liefert Schluessel + Platzhalter, damit der Aufrufer uebersetzt.
 */
function phaseLabel(phase: AnalysisPhaseEvent): {
  key: string
  params?: Record<string, number>
} {
  switch (phase.kind) {
    case 'verifying':
      return { key: 'analysis.phaseVerifying' }
    case 'chunk':
      return {
        key: 'analysis.phaseChunk',
        params: { current: phase.current, total: phase.total }
      }
    case 'merging':
      return { key: 'analysis.phaseMerging' }
    case 'deadlines':
      return { key: 'analysis.phaseDeadlines' }
    default:
      return { key: 'analysis.phaseAnalyzing' }
  }
}

export function AnalysisPage() {
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const { t, i18n } = useTranslation()
  const docId = params.get('doc')
  const mode = (params.get('mode') || 'plain') as AnalysisMode
  /** Kam der Nutzer ueber den Ein-Klick-Flow hierher? Dann erklaeren wir das kurz. */
  const autoStarted = params.get('auto') === '1'
  const sourceAnalysisId = params.get('from') ?? undefined

  const [analysis, setAnalysis] = useState<AnalysisState>({ kind: 'idle' })
  const chat = useAnalysisChat(docId)
  const [freeQuestion, setFreeQuestion] = useState('')
  const [askedQuestion, setAskedQuestion] = useState<string | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const [exportNotice, setExportNotice] = useState<string | null>(null)
  const { settings } = useSettings()
  const [doc, setDoc] = useState<DoziiDocument | null>(null)
  const [documentType, setDocumentType] = useState<string | null>(null)
  /** Aktuell gewaehltes Modell - fuer die Warnung bei zu kleinen Modellen. */
  const selectedModel = settings?.selectedModel ?? ''
  const [letterNotes, setLetterNotes] = useState('')
  const [showOriginal, setShowOriginal] = useState(false)
  const [activeQuoteId, setActiveQuoteId] = useState<string | null>(null)
  const speech = useSpeech()

  const responseRef = useRef<HTMLDivElement>(null)
  const isNearBottomRef = useRef(true)
  const pendingChunkRef = useRef('')
  const rafRef = useRef<number | null>(null)
  const exportNoticeTimerRef = useRef<number | undefined>(undefined)
  const exportErrorTimerRef = useRef<number | undefined>(undefined)

  const cancelPendingRaf = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    pendingChunkRef.current = ''
  }, [])

  // Streaming hooks - these centralize listener lifecycle so listeners
  // are always removed on unmount and before re-registering for a new run.
  const analysisStream = useStreamingInvocation<AnalysisRunResult, AnalysisPhaseEvent>(
    window.api.analysis
  )

  useEffect(() => {
    return () => {
      cancelPendingRaf()
      window.clearTimeout(exportNoticeTimerRef.current)
      window.clearTimeout(exportErrorTimerRef.current)
    }
  }, [cancelPendingRaf])

  const handleResponseScroll = useCallback(() => {
    const el = responseRef.current
    if (!el) return
    isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }, [])

  // Auto-scroll during analysis streaming only if the user hasn't scrolled up to read
  useEffect(() => {
    if (responseRef.current && analysis.kind === 'streaming' && isNearBottomRef.current) {
      responseRef.current.scrollTop = responseRef.current.scrollHeight
    }
  }, [analysis])

  // Load document and reset per-document UI state when docId changes
  useEffect(() => {
    setDoc(null)
    setDocumentType(null)
    setLetterNotes('')
    setFreeQuestion('')
    setAskedQuestion(null)
    setShowOriginal(false)
    setActiveQuoteId(null)
    if (!docId) return
    let cancelled = false
    // Load the document so parsers can validate evidence quotes against it
    window.api.documents
      .getById(docId)
      .then((d) => {
        if (!cancelled && d) setDoc(d)
      })
      .catch(logRejection('AnalysisPage', 'documents.getById'))
    window.api.documents
      .getFirstImpression(docId)
      .then((fi) => {
        if (!cancelled) setDocumentType(fi?.documentType ?? null)
      })
      .catch(() => {
        if (!cancelled) setDocumentType(null)
      })
    return () => {
      cancelled = true
    }
  }, [docId])

  /**
   * Passende Briefart zur Dokumentart vorschlagen. Der Nutzer kann jede andere
   * waehlen - der Vorschlag spart nur den Denkschritt.
   */
  const suggestedLetterKind = useMemo<LetterKind | undefined>(() => {
    switch (documentType) {
      case 'bescheid':
        return 'widerspruch'
      case 'rechnung':
        return 'mahnung-antwort'
      case 'arbeitszeugnis':
        return 'zeugnis-nachbesserung'
      case 'vertrag':
        return 'kuendigung'
      default:
        return undefined
    }
  }, [documentType])

  const startAnalysis = useCallback(
    async (question?: string, extra?: AnalysisExtra) => {
      if (!docId) return
      cancelPendingRaf()
      speech.stop()
      isNearBottomRef.current = true
      setAskedQuestion(question ?? null)
      setExportError(null)
      setShowOriginal(false)
      setAnalysis({ kind: 'streaming', text: '', phase: { kind: 'analyzing' } })

      const flushChunks = (): void => {
        rafRef.current = null
        const chunk = pendingChunkRef.current
        if (!chunk) return
        pendingChunkRef.current = ''
        setAnalysis((s) => (s.kind === 'streaming' ? { ...s, text: s.text + chunk } : s))
      }

      await analysisStream.run(
        (runId) => window.api.analysis.run(docId, mode, question, extra, runId),
        {
          // Beim Wechsel auf "verifizieren" oder "zusammenfuehren" wird `text`
          // zurueckgesetzt: die saubere Endausgabe ersetzt die Zwischenstaende.
          onPhase: (phase) => {
            if (phase.kind === 'verifying' || phase.kind === 'merging') {
              cancelPendingRaf()
            }
            setAnalysis((s) => {
              if (s.kind !== 'streaming') return s
              if (phase.kind === 'verifying' || phase.kind === 'merging') {
                return { ...s, phase, text: '' }
              }
              return { ...s, phase }
            })
          },
          onReset: () => {
            cancelPendingRaf()
            setAnalysis((s) => (s.kind === 'streaming' ? { ...s, text: '' } : s))
          },
          onChunk: (chunk) => {
            pendingChunkRef.current += chunk
            if (rafRef.current === null) {
              rafRef.current = requestAnimationFrame(flushChunks)
            }
          },
          onComplete: (result) => {
            const trailing = pendingChunkRef.current
            cancelPendingRaf()
            setAnalysis((s) => {
              const streamed = (s.kind === 'streaming' ? s.text : '') + trailing
              // Bevorzuge das final gespeicherte Ergebnis aus dem Hauptprozess
              // (wichtig bei Pass-2-Fallback auf Pass 1 oder nicht gestreamten Zeilen).
              const text = result?.analysis?.result || streamed
              if (result?.aborted) {
                // Freeform re-opens the input after abort so user can ask again
                if (mode === 'freeform') {
                  return { kind: 'idle' }
                }
                return { kind: 'aborted', text }
              }
              return { kind: 'done', text, result }
            })
          },
          onError: (err) => {
            const trailing = pendingChunkRef.current
            cancelPendingRaf()
            setAnalysis((s) => ({
              kind: 'error',
              message: err,
              partial: (s.kind === 'streaming' ? s.text : '') + trailing
            }))
          }
        }
      )
    },
    [docId, mode, analysisStream, cancelPendingRaf, speech]
  )

  // Automatisch starten - ausser bei Modi, die erst eine Eingabe brauchen:
  // 'freeform' braucht die Frage, 'letter' die Briefart.
  //
  // Der Moduswechsel laeuft ueber denselben Router-Pfad, die Komponente bleibt
  // also montiert. Ohne das Zuruecksetzen blieb das vorherige Ergebnis stehen -
  // wer aus einer fertigen Analyse heraus "Antwort schreiben" waehlte, sah nie
  // die Briefart-Auswahl, sondern weiter das alte Ergebnis.
  useEffect(() => {
    speech.stop()
    cancelPendingRaf()
    if (!docId) return
    if (mode === 'freeform' || mode === 'letter') {
      void analysisStream.abort()
      analysisStream.cleanup()
      setAnalysis({ kind: 'idle' })
      setAskedQuestion(null)
      setShowOriginal(false)
      return
    }
    void startAnalysis()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, mode])

  const startLetter = useCallback(
    (kind: LetterKind) => {
      startAnalysis(undefined, {
        letterKind: kind,
        sourceAnalysisId,
        userNotes: letterNotes.trim() || undefined
      })
    },
    [startAnalysis, sourceAnalysisId, letterNotes]
  )

  /** Aus einem Ergebnis heraus einen Brief schreiben - mit Bezug auf diese Analyse. */
  const goToLetter = useCallback(() => {
    if (!docId) return
    const from =
      analysis.kind === 'done' && analysis.result ? `&from=${analysis.result.analysis.id}` : ''
    navigate(`/analysis?doc=${docId}&mode=letter${from}`)
  }, [docId, analysis, navigate])

  const handleStopAnalysis = useCallback(() => {
    void analysisStream.abort()
  }, [analysisStream])

  // Hinweise aus dem Export-Menue verschwinden nach ein paar Sekunden wieder.
  const clearExportMessages = useCallback(() => {
    window.clearTimeout(exportNoticeTimerRef.current)
    window.clearTimeout(exportErrorTimerRef.current)
    setExportError(null)
    setExportNotice(null)
  }, [])
  const showExportNotice = useCallback((message: string) => {
    setExportNotice(message)
    window.clearTimeout(exportNoticeTimerRef.current)
    exportNoticeTimerRef.current = window.setTimeout(() => setExportNotice(null), 8000)
  }, [])
  const showExportError = useCallback((message: string) => {
    setExportError(message)
    window.clearTimeout(exportErrorTimerRef.current)
    exportErrorTimerRef.current = window.setTimeout(() => setExportError(null), 8000)
  }, [])

  const handleCopy = useCallback((text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {
      /* Zwischenablage nicht verfuegbar - kein harter Fehler */
    })
  }, [])

  // Parse the structured response once streaming is done.
  // Pass doc.extractedText for evidence validation - parsers will filter
  // hallucinated findings whose quotes don't appear in the original text.
  const parsed = useMemo(() => {
    if (analysis.kind !== 'done' || !analysis.text) return null
    const docText = doc?.extractedText
    try {
      switch (mode) {
        case 'plain':
          return { type: 'plain' as const, data: parsePlainLanguage(analysis.text, docText) }
        case 'grammar':
          return { type: 'grammar' as const, data: parseGrammar(analysis.text, docText) }
        case 'formulation':
          return {
            type: 'formulation' as const,
            data: parseFormulation(analysis.text, docText)
          }
        case 'arbeitszeugnis':
          return {
            type: 'arbeitszeugnis' as const,
            data: parseArbeitszeugnis(analysis.text, docText)
          }
        case 'contract':
          return {
            type: 'contract' as const,
            data: parseContractCheck(analysis.text, docText ?? '')
          }
        case 'summary':
          return { type: 'summary' as const, data: parseSummary(analysis.text) }
        case 'letter':
          return { type: 'letter' as const, data: parseLetter(analysis.text) }
        default:
          return null
      }
    } catch {
      return null
    }
  }, [analysis, mode, doc])

  /**
   * Zitate aus dem Ergebnis, die im Originaltext markiert werden koennen.
   * Nur belegte Befunde - unbelegte wuerden eine Sicherheit vortaeuschen,
   * die es nicht gibt.
   */
  const highlightQueries = useMemo<HighlightQuery[]>(() => {
    if (!parsed) return []
    if (parsed.type === 'arbeitszeugnis' && parsed.data) {
      return parsed.data.codedPhrases
        .filter((phrase) => phrase.verified)
        .map((phrase, idx) => ({
          id: `az-${idx}`,
          quote: phrase.evidence ?? phrase.phrase,
          severity: phrase.severity
        }))
    }
    if (parsed.type === 'contract' && parsed.data) {
      const queries: HighlightQuery[] = []
      const seenQuotes = new Set<string>()
      parsed.data.clauses
        .filter((clause) => clause.verified && clause.quote)
        .forEach((clause, idx) => {
          seenQuotes.add(clause.quote)
          queries.push({
            id: `clause-${idx}`,
            quote: clause.quote,
            severity: clause.severity
          })
        })
      // Auch Klausel-Radar-Treffer in die Highlight-Liste aufnehmen, damit
      // "Im Dokument zeigen" auf Radar-Karten ebenfalls die Fundstelle anspringt.
      if (doc?.extractedText) {
        for (const finding of scanKlauseln(doc.extractedText)) {
          if (!finding.quote || seenQuotes.has(finding.quote)) continue
          seenQuotes.add(finding.quote)
          queries.push({
            id: `radar-${finding.id}`,
            quote: finding.quote,
            severity: finding.severity
          })
        }
      }
      return queries
    }
    return []
  }, [parsed, doc])

  const handleShowInText = useCallback(
    (quote: string) => {
      const match = highlightQueries.find((q) => q.quote === quote)
      setShowOriginal(true)
      setActiveQuoteId(match?.id ?? null)
    },
    [highlightQueries]
  )

  /**
   * Vorbehalt zum Ergebnis (gekuerzt / in Abschnitten analysiert). Kommt als
   * JSON aus dem Hauptprozess; kaputtes JSON wird still ignoriert - ein
   * fehlender Hinweis ist besser als eine kaputte Seite.
   */
  const notice = useMemo<AnalysisNotice | null>(() => {
    if (analysis.kind !== 'done' || !analysis.result?.analysis.notice) return null
    try {
      const parsed = JSON.parse(analysis.result.analysis.notice) as AnalysisNotice
      return typeof parsed?.chunks === 'number' ? parsed : null
    } catch {
      return null
    }
  }, [analysis])

  /**
   * Taugt das gewaehlte Modell fuer diesen Modus? Zeugnis-Decoder und
   * Vertrags-Check verlangen striktes JSON nach einem sehr langen Prompt.
   */
  const modelTooSmall =
    EVIDENCE_MODES.has(mode) && selectedModel.length > 0 && !isHeavyModeCapable(selectedModel)

  /** Was vorgelesen wird: die Kernaussagen als Prosa, niemals rohes JSON oder Markdown. */
  const speakableText = useMemo(() => {
    if (analysis.kind !== 'done') return ''
    if (parsed?.type === 'plain' && parsed.data) {
      const p = parsed.data
      return [p.headline, p.urgencyReason, p.demand, p.ifNothing, ...p.actions.map((a) => a.text)]
        .filter(Boolean)
        .join('. ')
    }
    if (parsed?.type === 'letter' && parsed.data) {
      return [parsed.data.subject, parsed.data.body].filter(Boolean).join('. ')
    }
    if (parsed?.type === 'contract' && parsed.data) {
      const c = parsed.data
      return [
        c.overallRisk.reasoning,
        c.summary,
        ...c.clauses
          .filter((cl) => cl.verified)
          .map((cl) => [cl.title, cl.plain].filter(Boolean).join(': '))
      ]
        .filter(Boolean)
        .join('. ')
    }
    if (parsed?.type === 'arbeitszeugnis' && parsed.data) {
      const a = parsed.data
      const gradeIntro = a.notGenuineZeugnis
        ? ''
        : a.contentGrade.conflicted
          ? a.contentGrade.reasoning
          : `${t('results.az.note')} ${a.contentGrade.grade}, ${a.contentGrade.label ?? ''}. ${a.contentGrade.reasoning}`
      return [gradeIntro, a.summary, ...a.codedPhrases.map((cp) => `${cp.phrase}: ${cp.decoded}`)]
        .filter(Boolean)
        .join('. ')
    }
    if (parsed?.type === 'summary' && parsed.data) {
      const s = parsed.data
      return [s.title, s.summary, ...s.keyPoints, ...s.actionItems.map((i) => i.text)]
        .filter(Boolean)
        .join('. ')
    }
    if (parsed?.type === 'grammar' && parsed.data) {
      const g = parsed.data
      return [
        g.overall.quality,
        g.overall.summary,
        ...g.errors.map((e) => `${e.type}: ${e.original} -> ${e.correction}`)
      ]
        .filter(Boolean)
        .join('. ')
    }
    if (parsed?.type === 'formulation' && parsed.data) {
      const f = parsed.data
      return [f.toneRecommendation, f.overallImpression, f.revisedFullText]
        .filter(Boolean)
        .join('. ')
    }
    // Markdown-Auszeichnung und Denkbloecke entfernen, damit nicht "Sternchen" vorgelesen wird.
    return stripThinking(analysis.text)
      .replace(/[#*_`>|-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }, [analysis, parsed, t])

  if (!docId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 text-center">
        <FileSearch size={28} className="text-brand-cyan" aria-hidden="true" />
        <p className="text-brand-text-dim">{t('analysis.noDocument')}</p>
        <button
          type="button"
          onClick={() => navigate('/')}
          className="rounded-xl bg-brand-cyan px-5 py-2.5 text-sm font-semibold text-brand-dark transition-colors hover:bg-brand-cyan-dim"
        >
          {t('nav.upload')}
        </button>
      </div>
    )
  }

  const currentText =
    analysis.kind === 'streaming'
      ? analysis.text
      : analysis.kind === 'done'
        ? analysis.text
        : analysis.kind === 'aborted'
          ? analysis.text
          : analysis.kind === 'error'
            ? analysis.partial
            : ''
  const displayMarkdown =
    mode === 'arbeitszeugnis' ? stripTrailingJsonBlock(currentText) : currentText
  // Waehrend eine Analyse streamt, kein Chat: beide wuerden um das Modell
  // konkurrieren, und die Antwort bezoege sich auf ein halbes Ergebnis.
  const showChat =
    analysis.kind === 'done' ||
    analysis.kind === 'aborted' ||
    (analysis.kind !== 'streaming' && chat.messages.length > 0)
  // Neue Analyse = frisch montierte Ansicht. Sonst blieben abgehakte Punkte und
  // aufgeklappte Karten aus dem vorherigen Ergebnis stehen.
  const resultKey =
    analysis.kind === 'done' && analysis.result ? analysis.result.analysis.id : `${docId}-${mode}`

  return (
    <div className="flex h-full flex-col gap-4">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={() => navigate(`/document/${docId}`)}
          aria-label={t('document.back')}
          title={t('document.back')}
          className="flex h-9 w-9 items-center justify-center rounded-lg text-brand-text-dim transition-colors hover:bg-brand-card hover:text-brand-text"
        >
          <ArrowLeft size={18} className="rtl-flip" aria-hidden="true" />
        </button>
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-cyan/10 text-brand-cyan">
          <FileSearch size={16} aria-hidden="true" />
        </div>
        <h1 className="flex-1 text-lg font-semibold text-brand-text-bright">
          {t(`analysis.modes.${mode}`)}
        </h1>

        {/* Status icons + phase text */}
        {analysis.kind === 'streaming' && (
          <div className="flex items-center gap-1.5" role="status" aria-live="polite">
            <Loader2 size={16} className="animate-spin text-brand-cyan" aria-hidden="true" />
            <span className="text-xs text-brand-text-dim">
              {t(phaseLabel(analysis.phase).key, phaseLabel(analysis.phase).params)}
            </span>
          </div>
        )}
        {analysis.kind === 'done' && (
          <CheckCircle2 size={16} className="text-brand-green" aria-hidden="true" />
        )}
        {analysis.kind === 'aborted' && (
          <CircleSlash size={16} className="text-brand-amber" aria-hidden="true" />
        )}
        {analysis.kind === 'error' && (
          <AlertCircle size={16} className="text-brand-red" aria-hidden="true" />
        )}

        {/* Stop button - only while streaming */}
        {analysis.kind === 'streaming' && (
          <button
            onClick={handleStopAnalysis}
            className="flex items-center gap-1.5 rounded-lg border border-brand-red/30 bg-brand-red/10 px-3 py-1.5 text-xs font-semibold text-brand-red transition-colors hover:bg-brand-red/20"
          >
            <Square size={12} fill="currentColor" aria-hidden="true" />
            {t('analysis.stop')}
          </button>
        )}

        {/* Restart button - after abort/done/error for modes that start on their own */}
        {(analysis.kind === 'done' || analysis.kind === 'aborted' || analysis.kind === 'error') &&
          mode !== 'freeform' &&
          mode !== 'letter' && (
            <button
              onClick={() => startAnalysis()}
              className="flex items-center gap-1.5 rounded-lg border border-brand-border px-3 py-1.5 text-xs text-brand-text-dim transition-colors hover:border-brand-cyan/30 hover:text-brand-cyan"
            >
              {t('analysis.restart')}
            </button>
          )}

        {/* Originaltext mit Belegstellen - nur wo es Zitate gibt */}
        {analysis.kind === 'done' && EVIDENCE_MODES.has(mode) && highlightQueries.length > 0 && (
          <button
            onClick={() => setShowOriginal((v) => !v)}
            aria-expanded={showOriginal}
            className="flex items-center gap-1.5 rounded-lg border border-brand-border px-3 py-1.5 text-xs text-brand-text-dim transition-colors hover:border-brand-cyan/30 hover:text-brand-cyan"
          >
            <ScanText size={12} aria-hidden="true" />
            {t('results.contract.showInText')}
          </button>
        )}

        {/* Vorlesen - fuer alle, die lange Texte nicht gut lesen koennen */}
        {analysis.kind === 'done' && speech.supported && speakableText.length > 0 && (
          <button
            type="button"
            onClick={() =>
              speech.speaking ? speech.stop() : speech.speak(speakableText, i18n.language)
            }
            title={speech.speaking ? t('analysis.speakStop') : t('analysis.speak')}
            aria-label={speech.speaking ? t('analysis.speakStop') : t('analysis.speak')}
            className="flex items-center gap-1.5 rounded-lg border border-brand-border px-3 py-1.5 text-xs text-brand-text-dim transition-colors hover:border-brand-cyan/30 hover:text-brand-cyan"
          >
            {speech.speaking ? (
              <VolumeX size={12} aria-hidden="true" />
            ) : (
              <Volume2 size={12} aria-hidden="true" />
            )}
            {speech.speaking ? t('analysis.speakStop') : t('analysis.speak')}
          </button>
        )}

        {/* Brief schreiben - der Schritt von "verstanden" zu "gehandelt" */}
        {analysis.kind === 'done' && mode !== 'letter' && (
          <button
            onClick={goToLetter}
            className="flex items-center gap-1.5 rounded-lg border border-brand-cyan/30 bg-brand-cyan/10 px-3 py-1.5 text-xs font-semibold text-brand-cyan transition-colors hover:bg-brand-cyan/20"
          >
            <PenLine size={12} aria-hidden="true" />
            {t('analysis.writeLetter')}
          </button>
        )}

        {/* Export - nur bei erfolgreichem Ergebnis */}
        {analysis.kind === 'done' && analysis.result && (
          <ExportMenu
            analysisId={analysis.result.analysis.id}
            onStart={clearExportMessages}
            onDone={showExportNotice}
            onError={showExportError}
          />
        )}
      </div>

      {/*
        Warnung vor zu kleinen Modellen. Genau hier ist der Schaden entstanden:
        ein 3B-Modell lieferte beim Zeugnis-Decoder "Note 1" mit dem Wortlaut
        "mangelhaft". Der Hinweis stand bisher nur im Logfile.
      */}
      {modelTooSmall && (
        <div className="flex items-start gap-2 rounded-xl border border-brand-amber/30 bg-brand-amber/5 px-4 py-3">
          <AlertCircle
            size={14}
            className="mt-0.5 flex-shrink-0 text-brand-amber"
            aria-hidden="true"
          />
          <p className="text-xs leading-relaxed text-brand-text-dim">
            {t('analysis.modelTooSmall', {
              model: selectedModel,
              recommended: DEFAULT_MODEL
            })}
          </p>
        </div>
      )}

      {/* Ein-Klick-Flow: kurz erklaeren, warum die Analyse von selbst lief */}
      {autoStarted && analysis.kind !== 'idle' && (
        <div className="flex items-center gap-2 rounded-xl border border-brand-cyan/20 bg-brand-cyan/5 px-4 py-2 text-xs text-brand-text-dim">
          <Wand2 size={12} className="text-brand-cyan" aria-hidden="true" />
          <span className="flex-1">{t('analysis.autoStarted')}</span>
          <button
            onClick={() => navigate(`/document/${docId}`)}
            className="font-semibold text-brand-cyan hover:underline"
          >
            {t('analysis.autoStartedChange')}
          </button>
        </div>
      )}

      {/* Freeform question input */}
      {mode === 'freeform' && analysis.kind === 'idle' && (
        <div className="flex gap-2">
          <input
            type="text"
            value={freeQuestion}
            onChange={(e) => setFreeQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && freeQuestion.trim()) {
                startAnalysis(freeQuestion)
              }
            }}
            placeholder={t('analysis.askPlaceholder')}
            className="flex-1 rounded-xl border border-brand-border bg-brand-dark/80 px-4 py-3 text-sm text-brand-text placeholder:text-brand-text-dim/70 focus:border-brand-cyan/50 focus:outline-none focus:ring-1 focus:ring-brand-cyan/20"
          />
          <button
            onClick={() => freeQuestion.trim() && startAnalysis(freeQuestion)}
            disabled={!freeQuestion.trim()}
            aria-label={t('analysis.send')}
            className="flex h-11 w-11 items-center justify-center rounded-xl bg-brand-cyan text-brand-dark transition-all hover:bg-brand-cyan-dim disabled:opacity-40"
          >
            <Send size={16} className="rtl-flip" aria-hidden="true" />
          </button>
        </div>
      )}

      {/*
        Vorbehalte zum Ergebnis. Kommen als Daten aus dem Hauptprozess, nicht
        als angehaengter Text - sonst waeren sie in den Karten-Ansichten
        (Zeugnis-Decoder, Vertrags-Check) unsichtbar, und genau dort sind die
        Aussagen am schaerfsten.
      */}
      {notice && (
        <div className="flex items-start gap-2 rounded-xl border border-brand-amber/30 bg-brand-amber/5 px-4 py-3">
          <AlertCircle
            size={14}
            className="mt-0.5 flex-shrink-0 text-brand-amber"
            aria-hidden="true"
          />
          <div className="space-y-1 text-xs leading-relaxed text-brand-text-dim">
            {notice.truncated && <p>{t('analysis.noticeTruncated')}</p>}
            {notice.chunks > 1 && <p>{t('analysis.chunkedNotice', { count: notice.chunks })}</p>}
            {notice.truncatedChunks > 0 && (
              <p className="font-semibold text-brand-amber">
                {t('analysis.noticeChunksTruncated', { count: notice.truncatedChunks })}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Error */}
      {analysis.kind === 'error' && (
        <div role="alert" className="rounded-xl border border-brand-red/30 bg-brand-red/5 p-4">
          <p className="text-sm text-brand-red">{analysis.message}</p>
          {/*
            Hier und nicht nur in den Einstellungen: im Moment des Aergers
            klickt jemand auf "Bericht erstellen", drei Menues spaeter nicht
            mehr. Ohne Berichte erfahren wir nie, ob es auf fremder Hardware
            laeuft.
          */}
          <DiagnosticReportCard compact />
        </div>
      )}
      {exportError && (
        <div role="alert" className="rounded-xl border border-brand-red/30 bg-brand-red/5 p-4">
          <p className="text-sm text-brand-red">{exportError}</p>
        </div>
      )}
      {exportNotice && (
        <div role="status" className="rounded-xl border border-brand-green/30 bg-brand-green/5 p-4">
          <p className="break-all text-sm text-brand-green">{exportNotice}</p>
        </div>
      )}
      {chat.chat.kind === 'error' && (
        <div role="alert" className="rounded-xl border border-brand-red/30 bg-brand-red/5 p-4">
          <p className="text-sm text-brand-red">{chat.chat.message}</p>
        </div>
      )}

      {/* Gestellte Freitext-Frage ueber dem Ergebnis anzeigen */}
      {mode === 'freeform' && askedQuestion && analysis.kind !== 'idle' && (
        <div className="rounded-xl border border-brand-cyan/20 bg-brand-cyan/5 px-4 py-3">
          <p className="text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
            {t('analysis.yourQuestion')}
          </p>
          <p className="mt-1 text-sm text-brand-text">{askedQuestion}</p>
        </div>
      )}

      {/* Analysis response area */}
      <div
        ref={responseRef}
        onScroll={handleResponseScroll}
        className="flex-1 overflow-y-auto rounded-2xl border border-brand-border bg-brand-card/40 p-6"
      >
        {/* Briefart waehlen, bevor es losgeht */}
        {mode === 'letter' && analysis.kind === 'idle' && (
          <LetterKindPicker
            key={docId}
            suggested={suggestedLetterKind}
            notes={letterNotes}
            onNotesChange={setLetterNotes}
            onStart={startLetter}
          />
        )}

        {analysis.kind === 'idle' && mode !== 'letter' && (
          <p className="text-sm text-brand-text-dim">
            {mode === 'freeform' ? t('analysis.idleFreeform') : t('analysis.idleStarting')}
          </p>
        )}

        {/* Originaltext mit markierten Belegstellen */}
        {showOriginal && doc?.extractedText && highlightQueries.length > 0 && (
          <div className="mb-6">
            <HighlightedDocument
              documentText={doc.extractedText}
              queries={highlightQueries}
              activeId={activeQuoteId}
              onSelect={setActiveQuoteId}
            />
          </div>
        )}

        {currentText && (
          <>
            {analysis.kind === 'streaming' || !parsed?.data ? (
              <MarkdownView content={displayMarkdown} />
            ) : parsed.type === 'plain' && parsed.data ? (
              <PlainLanguageView key={resultKey} result={parsed.data} onWriteLetter={goToLetter} />
            ) : parsed.type === 'grammar' && parsed.data ? (
              <GrammarResults result={parsed.data} />
            ) : parsed.type === 'formulation' && parsed.data ? (
              <FormulationSuggestions result={parsed.data} />
            ) : parsed.type === 'arbeitszeugnis' && parsed.data ? (
              <ArbeitszeugnisDecoder
                key={resultKey}
                result={parsed.data}
                onShowInText={handleShowInText}
                documentText={doc?.extractedText}
              />
            ) : parsed.type === 'contract' && parsed.data ? (
              <ContractCheck
                key={resultKey}
                result={parsed.data}
                onShowInText={handleShowInText}
                documentText={doc?.extractedText}
              />
            ) : parsed.type === 'summary' && parsed.data ? (
              <SummaryView result={parsed.data} />
            ) : parsed.type === 'letter' && parsed.data ? (
              <LetterView key={resultKey} result={parsed.data} onCopy={handleCopy} />
            ) : (
              <MarkdownView content={displayMarkdown} />
            )}
          </>
        )}

        {analysis.kind === 'streaming' && (
          <span className="ms-1 inline-block h-4 w-2 animate-pulse bg-brand-cyan" />
        )}

        {analysis.kind === 'aborted' && (
          <div className="mt-4 rounded-xl border border-brand-amber/30 bg-brand-amber/5 p-3">
            <p className="flex items-center gap-2 text-xs text-brand-amber">
              <CircleSlash size={12} aria-hidden="true" />
              {t('analysis.aborted')}
            </p>
          </div>
        )}

        {/* Chat messages */}
        {showChat && chat.messages.length > 0 && (
          <ChatThread messages={chat.messages} chat={chat.chat} onClear={chat.clear} />
        )}
      </div>

      {/* Chat input */}
      {showChat && (
        <ChatInput
          onSend={chat.send}
          onStop={chat.stop}
          streaming={chat.chat.kind === 'streaming'}
          hasMessages={chat.messages.length > 0}
        />
      )}
    </div>
  )
}
