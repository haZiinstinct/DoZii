import { memo, useId, useMemo, useState } from 'react'
import {
  Award,
  AlertTriangle,
  AlertOctagon,
  CheckCircle2,
  Minus,
  Plus,
  X,
  FileX,
  Heart,
  Gift,
  TrendingUp,
  ChevronDown,
  ChevronUp,
  ShieldCheck,
  LogOut,
  Flag,
  Ruler,
  Search
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type {
  ArbeitszeugnisResult,
  ZeugnisSeverity,
  ZeugnisAssessment,
  ZeugnisCodedPhrase,
  ZeugnisGrade
} from '@/lib/parse-analysis'
import { findZeugnisFormeln, type FormelMatch } from '@shared/zeugnis-formel'

interface Props {
  result: ArbeitszeugnisResult
  /** Springt zur Belegstelle im Originaltext. */
  onShowInText?: (quote: string) => void
  /** Originaltext - Grundlage der Gegenprobe ueber die Hauptformel. */
  documentText?: string
}

function localizeImportance(raw: string, t: TFunction): string {
  const lower = raw.trim().toLowerCase()
  if (lower === 'high' || lower === 'hoch' || lower === 'critical' || lower === 'kritisch') {
    return t('severity.high')
  }
  if (lower === 'medium' || lower === 'mittel') return t('severity.medium')
  if (lower === 'low' || lower === 'niedrig') return t('severity.low')
  return raw
}

function gradeColor(grade: number): {
  bg: string
  text: string
  border: string
  ring: string
  fill: string
} {
  if (grade <= 1)
    return {
      bg: 'bg-brand-green/10',
      text: 'text-brand-green',
      border: 'border-brand-green/30',
      ring: 'ring-brand-green/20',
      fill: 'bg-brand-green'
    }
  if (grade <= 2)
    return {
      bg: 'bg-brand-cyan/10',
      text: 'text-brand-cyan',
      border: 'border-brand-cyan/30',
      ring: 'ring-brand-cyan/20',
      fill: 'bg-brand-cyan'
    }
  if (grade <= 3)
    return {
      bg: 'bg-brand-amber/10',
      text: 'text-brand-amber',
      border: 'border-brand-amber/30',
      ring: 'ring-brand-amber/20',
      fill: 'bg-brand-amber'
    }
  if (grade <= 4)
    return {
      bg: 'bg-brand-orange/10',
      text: 'text-brand-orange',
      border: 'border-brand-orange/30',
      ring: 'ring-brand-orange/20',
      fill: 'bg-brand-orange'
    }
  return {
    bg: 'bg-brand-red/10',
    text: 'text-brand-red',
    border: 'border-brand-red/30',
    ring: 'ring-brand-red/20',
    fill: 'bg-brand-red'
  }
}

const severityConfig: Record<
  ZeugnisSeverity,
  { bg: string; border: string; text: string; icon: React.ReactNode; labelKey: string }
> = {
  green: {
    bg: 'bg-brand-green/5',
    border: 'border-brand-green/30',
    text: 'text-brand-green',
    icon: <CheckCircle2 size={14} aria-hidden="true" />,
    labelKey: 'results.az.sevGreen'
  },
  yellow: {
    bg: 'bg-brand-amber/5',
    border: 'border-brand-amber/30',
    text: 'text-brand-amber',
    icon: <AlertTriangle size={14} aria-hidden="true" />,
    labelKey: 'results.az.sevYellow'
  },
  red: {
    bg: 'bg-brand-red/5',
    border: 'border-brand-red/30',
    text: 'text-brand-red',
    icon: <AlertOctagon size={14} aria-hidden="true" />,
    labelKey: 'results.az.sevRed'
  }
}

function assessmentIcon(assessment: ZeugnisAssessment | null): React.ReactNode {
  switch (assessment) {
    case 'positive':
      return <Plus size={14} className="text-brand-green" />
    case 'neutral':
      return <Minus size={14} className="text-brand-text-dim" />
    case 'negative':
    case 'missing_negative':
      return <X size={14} className="text-brand-red" />
    default:
      return null
  }
}

function assessmentColor(assessment: ZeugnisAssessment | null): string {
  switch (assessment) {
    case 'positive':
      return 'border-brand-green/30 bg-brand-green/5'
    case 'neutral':
      return 'border-brand-border bg-brand-card/40'
    case 'negative':
    case 'missing_negative':
      return 'border-brand-red/30 bg-brand-red/5'
    default:
      return 'border-brand-border bg-brand-card/40'
  }
}

function GradeScale({
  grade,
  fillClass
}: {
  grade: number
  fillClass: string
}): React.ReactElement {
  return (
    <div className="flex items-center gap-1.5">
      {[1, 2, 3, 4, 5, 6].map((n) => (
        <div
          key={n}
          className={`h-3 flex-1 rounded-full transition-colors ${
            n <= grade ? fillClass : 'bg-brand-border'
          }`}
        />
      ))}
    </div>
  )
}

function GradeHero({ title, data }: { title: string; data: ZeugnisGrade }): React.ReactElement {
  const { t } = useTranslation()
  const colors = gradeColor(data.grade)
  const label = data.label ?? t(`results.az.grade${data.grade}`)

  /*
   * Zahl und Wortlaut widersprechen sich (beobachtet: "Note 1" mit dem Label
   * "mangelhaft" und einer Begruendung voller Maengel). Dann wird KEINE der
   * beiden Noten als Ergebnis hingestellt - eine falsche Note ist schlimmer
   * als eine fehlende, gerade wenn jemand sein Zeugnis danach beurteilt.
   */
  if (data.conflicted && data.labelGrade !== undefined) {
    return (
      <div className="rounded-2xl border border-brand-amber/40 bg-brand-amber/5 p-6">
        <div className="mb-3 flex items-center gap-2">
          <AlertTriangle size={14} className="text-brand-amber" aria-hidden="true" />
          <p className="text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
            {title}
          </p>
          <span className="ms-auto rounded-lg border border-brand-border bg-brand-darker/60 px-2 py-0.5 text-[0.6875rem] font-semibold uppercase text-brand-text-dim">
            {t('results.az.confidence')}: {t('severity.low')}
          </span>
        </div>

        <p className="mb-2 font-mono text-3xl font-bold text-brand-amber">
          {t('results.az.gradeConflict')}
        </p>
        <p className="text-xs leading-relaxed text-brand-text">
          {t('results.az.gradeConflictDesc', {
            grade: data.grade,
            label: data.label,
            labelGrade: data.labelGrade
          })}
        </p>

        {data.reasoning && (
          <p className="mt-3 text-xs leading-relaxed text-brand-text-dim">{data.reasoning}</p>
        )}
      </div>
    )
  }

  return (
    <div className={`rounded-2xl border p-6 ${colors.border} ${colors.bg}`}>
      <div className="mb-3 flex items-center gap-2">
        <Award size={14} className={colors.text} aria-hidden="true" />
        <p className="text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
          {title}
        </p>
        <span className="ms-auto rounded-lg border border-brand-border bg-brand-darker/60 px-2 py-0.5 text-[0.6875rem] font-semibold uppercase text-brand-text-dim">
          {t('results.az.confidence')}: {localizeImportance(data.confidence, t)}
        </span>
      </div>

      <div className="mb-3 flex items-baseline gap-3">
        <span className={`font-mono text-3xl font-bold ${colors.text}`}>
          {t('results.az.note')} {data.grade}
        </span>
        <span className={`text-lg font-semibold ${colors.text}`}>{label}</span>
      </div>

      <GradeScale grade={data.grade} fillClass={colors.fill} />

      {data.reasoning && (
        <p className="mt-3 text-xs leading-relaxed text-brand-text">{data.reasoning}</p>
      )}
    </div>
  )
}

function RedFlagsBlock({ phrases }: { phrases: ZeugnisCodedPhrase[] }): React.ReactElement | null {
  const { t } = useTranslation()
  const redPhrases = phrases.filter((p) => p.severity === 'red').slice(0, 3)
  if (redPhrases.length === 0) return null

  return (
    <div className="rounded-2xl border border-brand-red/30 bg-brand-red/5 p-6">
      <h3 className="mb-4 flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-brand-red">
        <Flag size={14} aria-hidden="true" />
        {t('results.az.redFlags', { count: redPhrases.length })}
      </h3>
      <div className="space-y-3">
        {redPhrases.map((p, idx) => (
          <div
            key={idx}
            className="flex items-start gap-3 rounded-xl border border-brand-red/20 bg-brand-darker/40 p-3"
          >
            <AlertOctagon
              size={16}
              className="mt-0.5 flex-shrink-0 text-brand-red"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <blockquote
                dir="auto"
                className="mb-1 border-s-2 border-brand-red/40 ps-3 text-sm italic text-brand-text"
              >
                &quot;{p.phrase}&quot;
              </blockquote>
              <p className="text-xs text-brand-red">
                <span className="font-semibold">{t('results.az.reallyMeant')}</span> {p.decoded}
              </p>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

/**
 * Gegenprobe zur Note aus dem Modell.
 *
 * Die Zufriedenheitsformel laesst sich ohne KI auswerten - sie ist eine feste
 * Tabelle. Die Messung hat gezeigt, dass Modelle die Wendung zwar zitieren,
 * aber falsch umrechnen: aus "stets zu unserer vollsten Zufriedenheit" wurde
 * eine Vier. Hier steht deshalb schwarz auf weiss, was im Text tatsaechlich
 * steht und welche Note das nach ueblicher Lesart ergibt.
 *
 * Ueberschrieben wird die Note NICHT: versteckte Codes und fehlende
 * Abschnitte druecken die Gesamtnote zu Recht unter die Hauptformel. Nur
 * BESSER als die Hauptformel kann sie nicht sein - das wird gemeldet.
 */
function FormelCheck({
  documentText,
  contentGrade,
  conflicted
}: {
  documentText: string
  contentGrade: number
  conflicted?: boolean
}): React.ReactElement | null {
  const { t } = useTranslation()
  const formeln = useMemo(() => findZeugnisFormeln(documentText), [documentText])

  if (formeln.ambiguous) {
    return (
      <FormelBox tone="amber">
        <p className="text-xs text-brand-text">{t('results.az.formelAmbiguous')}</p>
        <FormelQuotes matches={formeln.matches} />
      </FormelBox>
    )
  }

  const hauptformel = formeln.hauptformelGrade
  if (hauptformel === undefined) {
    /*
     * Keine der ueblichen Wendungen im Text. Das heisst entweder: es ist gar
     * kein Zeugnis (granite4.1:8b benotete ein Kuendigungsschreiben, weil
     * darin das Wort "Arbeitszeugnis" vorkam), oder es ist ein einfaches
     * Zeugnis ohne Bewertung nach Paragraf 109 GewO. In beiden Faellen steht
     * die Note allein auf der Einschaetzung des Modells - das gehoert dazu.
     */
    return (
      <FormelBox tone="neutral">
        <p className="text-xs text-brand-text-dim">{t('results.az.formelMissing')}</p>
      </FormelBox>
    )
  }

  const match = formeln.matches.find((m) => m.kind === 'hauptformel')
  const tooGood = !conflicted && contentGrade < hauptformel

  return (
    <FormelBox tone={tooGood ? 'amber' : 'neutral'}>
      <p dir="auto" className="text-xs text-brand-text">
        {t('results.az.formelFound', { phrase: match?.text ?? '', grade: hauptformel })}
      </p>
      {!conflicted && (
        <p className="mt-1 text-xs text-brand-text-dim">
          {tooGood
            ? t('results.az.formelBetter', { grade: contentGrade, formel: hauptformel })
            : contentGrade === hauptformel
              ? t('results.az.formelAgrees')
              : t('results.az.formelWorse')}
        </p>
      )}
      <p className="mt-2 text-[0.6875rem] uppercase tracking-wider text-brand-text-dim">
        {t('results.az.formelHint')}
      </p>
    </FormelBox>
  )
}

function FormelBox({
  tone,
  children
}: {
  tone: 'amber' | 'neutral'
  children: React.ReactNode
}): React.ReactElement {
  const { t } = useTranslation()
  const border = tone === 'amber' ? 'border-brand-amber/40 bg-brand-amber/5' : 'border-brand-border'
  return (
    <div className={`rounded-xl border px-4 py-3 ${border}`}>
      <div className="mb-1 flex items-center gap-2">
        <Ruler size={12} className="text-brand-text-dim" aria-hidden="true" />
        <p className="text-[0.6875rem] font-semibold uppercase tracking-wider text-brand-text-dim">
          {t('results.az.formelTitle')}
        </p>
      </div>
      {children}
    </div>
  )
}

function FormelQuotes({ matches }: { matches: FormelMatch[] }): React.ReactElement {
  return (
    <ul className="mt-1 space-y-0.5">
      {matches
        .filter((m) => m.kind === 'hauptformel')
        .map((m) => (
          <li key={m.index} dir="auto" className="font-mono text-[0.6875rem] text-brand-text-dim">
            &bdquo;{m.text}&ldquo; &rarr; {m.grade}
          </li>
        ))}
    </ul>
  )
}

export const ArbeitszeugnisDecoder = memo(function ArbeitszeugnisDecoder({
  result,
  onShowInText,
  documentText
}: Props): React.ReactElement {
  const { t } = useTranslation()
  const baseId = useId()
  // Red phrases start expanded so the worst findings are visible without a click.
  // Keyed by result identity via lazy init so a new analysis resets the state.
  const [expanded, setExpanded] = useState<Set<number>>(() => {
    const set = new Set<number>()
    result.codedPhrases.forEach((cp, idx) => {
      if (cp.severity === 'red') set.add(idx)
    })
    return set
  })
  const [infoOpen, setInfoOpen] = useState(true)

  const toggleExpanded = (idx: number): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(idx)) next.delete(idx)
      else next.add(idx)
      return next
    })
  }

  if (result.notGenuineZeugnis) {
    return (
      <div className="rounded-2xl border border-brand-amber/30 bg-brand-amber/5 p-6">
        <div className="mb-3 flex items-center gap-3">
          <AlertTriangle size={24} className="text-brand-amber" aria-hidden="true" />
          <h2 className="text-lg font-bold text-brand-amber">{t('results.az.notGenuineTitle')}</h2>
        </div>
        <p className="text-sm text-brand-text">{t('results.az.notGenuineDesc')}</p>
        {result.summary && <p className="mt-3 text-xs text-brand-text-dim">{result.summary}</p>}
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {infoOpen && (
        <div className="rounded-2xl border border-brand-cyan/20 bg-brand-cyan/5 p-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-lg bg-brand-cyan/20 text-brand-cyan">
              <Award size={14} aria-hidden="true" />
            </div>
            <div className="flex-1 text-xs text-brand-text-dim leading-relaxed">
              <p className="mb-1 font-semibold text-brand-cyan">{t('results.az.dualTitle')}</p>
              <p>{t('results.az.dualDesc')}</p>
            </div>
            <button
              onClick={() => setInfoOpen(false)}
              className="text-brand-text-dim hover:text-brand-text"
              title={t('results.az.hideInfo')}
              aria-label={t('results.az.hideInfo')}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <GradeHero title={t('results.az.content')} data={result.contentGrade} />
        <GradeHero title={t('results.az.craft')} data={result.craftGrade} />
      </div>

      {documentText && (
        <FormelCheck
          documentText={documentText}
          contentGrade={result.contentGrade.grade}
          conflicted={result.contentGrade.conflicted}
        />
      )}

      {/*
        Haftungshinweis. Die Fristen und die Briefe hatten ihn laengst, die
        Note nicht - ausgerechnet die Aussage, mit der jemand zum Arbeitgeber
        geht.
      */}
      <p className="text-xs leading-relaxed text-brand-text-dim">{t('results.az.disclaimer')}</p>

      <div className="flex items-center gap-2 text-xs text-brand-text-dim">
        <span className="rounded-lg border border-brand-border bg-brand-darker/60 px-2 py-0.5 font-mono text-[0.6875rem] uppercase">
          {result.documentType}
        </span>
      </div>

      <RedFlagsBlock phrases={result.codedPhrases} />

      {result.sections.length > 0 && (
        <div className="rounded-2xl border border-brand-border bg-brand-card/40 p-6">
          <h3 className="mb-4 text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
            {t('results.az.sections')}
          </h3>
          <div className="space-y-3">
            {result.sections.map((section, idx) => {
              const sectionColors = section.grade ? gradeColor(section.grade) : null
              return (
                <div
                  key={idx}
                  className="rounded-xl border border-brand-border bg-brand-darker/40 p-4"
                >
                  <div className="mb-2 flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2">
                      {section.present ? (
                        <CheckCircle2 size={14} className="text-brand-green" aria-hidden="true" />
                      ) : (
                        <FileX size={14} className="text-brand-red" aria-hidden="true" />
                      )}
                      <span className="text-sm font-semibold text-brand-text-bright">
                        {section.name}
                      </span>
                    </div>
                    {section.grade && sectionColors && (
                      <span
                        className={`flex h-7 w-7 items-center justify-center rounded-lg font-mono text-sm font-bold ${sectionColors.bg} ${sectionColors.text} border ${sectionColors.border}`}
                      >
                        {section.grade}
                      </span>
                    )}
                  </div>
                  {section.excerpt && (
                    <blockquote
                      dir="auto"
                      className="my-2 border-s-2 border-brand-cyan/40 ps-3 text-xs italic text-brand-text-dim"
                    >
                      &quot;{section.excerpt}&quot;
                    </blockquote>
                  )}
                  {section.verified === false && (section.excerpt || section.evidence) && (
                    <span className="mb-1 inline-flex items-center gap-1 rounded-lg bg-brand-amber/10 px-2 py-0.5 text-[0.6875rem] font-semibold text-brand-amber">
                      <AlertTriangle size={10} aria-hidden="true" />
                      {t('results.contract.unverifiedBadge')}
                    </span>
                  )}
                  {section.assessment && (
                    <p className="text-xs text-brand-text-dim">{section.assessment}</p>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {result.codedPhrases.length > 0 && (
        <div>
          <h3 className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
            <AlertTriangle size={12} aria-hidden="true" />
            {t('results.az.allCodes', { count: result.codedPhrases.length })}
          </h3>
          <div className="space-y-3">
            {result.codedPhrases.map((cp, idx) => {
              const sev = severityConfig[cp.severity] ?? severityConfig.yellow
              const hasSuggestion =
                cp.suggestion &&
                (cp.suggestion.note2 || cp.suggestion.note3 || cp.suggestion.howToNegotiate)
              const isExpanded = expanded.has(idx)
              return (
                <div key={idx} className={`rounded-2xl border p-4 ${sev.bg} ${sev.border}`}>
                  <div className="mb-2 flex items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-xs font-semibold ${sev.text}`}
                    >
                      {sev.icon}
                      {t(sev.labelKey)}
                    </span>
                    {cp.verified && (
                      <span className="inline-flex items-center gap-1 rounded-lg bg-brand-green/10 px-2 py-0.5 text-[0.6875rem] font-semibold text-brand-green">
                        <ShieldCheck size={10} aria-hidden="true" />
                        {t('results.az.verified')}
                      </span>
                    )}
                  </div>
                  <blockquote
                    dir="auto"
                    className="my-2 border-s-2 border-brand-cyan/40 ps-3 text-sm italic text-brand-text"
                  >
                    &quot;{cp.phrase}&quot;
                  </blockquote>
                  <p className={`text-sm ${sev.text}`}>
                    <span className="font-semibold">{t('results.az.meaning')}</span> {cp.decoded}
                  </p>

                  {(hasSuggestion || (onShowInText && cp.verified)) && (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      {hasSuggestion && (
                        <button
                          type="button"
                          onClick={() => toggleExpanded(idx)}
                          aria-expanded={isExpanded}
                          aria-controls={`${baseId}-az-sug-${idx}`}
                          className="flex items-center gap-1.5 rounded-lg border border-brand-border bg-brand-darker/60 px-3 py-1.5 text-xs text-brand-text-dim transition-colors hover:border-brand-cyan/30 hover:text-brand-cyan"
                        >
                          {isExpanded ? (
                            <ChevronUp size={12} aria-hidden="true" />
                          ) : (
                            <ChevronDown size={12} aria-hidden="true" />
                          )}
                          {isExpanded ? t('results.az.suggestHide') : t('results.az.suggestShow')}
                        </button>
                      )}
                      {onShowInText && cp.verified && (
                        <button
                          type="button"
                          onClick={() => onShowInText(cp.evidence ?? cp.phrase)}
                          className="flex items-center gap-1.5 rounded-lg border border-brand-border bg-brand-darker/60 px-3 py-1.5 text-xs text-brand-text-dim transition-colors hover:border-brand-cyan/30 hover:text-brand-cyan"
                        >
                          <Search size={12} aria-hidden="true" />
                          {t('results.contract.showInText')}
                        </button>
                      )}
                    </div>
                  )}

                  {hasSuggestion && isExpanded && (
                    <div
                      id={`${baseId}-az-sug-${idx}`}
                      className="mt-3 space-y-3 rounded-xl border border-brand-border bg-brand-darker/40 p-4"
                    >
                      {cp.suggestion?.note2 && (
                        <div>
                          <p className="mb-1 text-[0.6875rem] font-semibold uppercase tracking-wider text-brand-cyan">
                            {t('results.az.altNote2')}
                          </p>
                          <p className="text-sm text-brand-text">
                            &quot;{cp.suggestion.note2}&quot;
                          </p>
                        </div>
                      )}
                      {cp.suggestion?.note3 && (
                        <div>
                          <p className="mb-1 text-[0.6875rem] font-semibold uppercase tracking-wider text-brand-text-dim">
                            {t('results.az.altNote3')}
                          </p>
                          <p className="text-sm text-brand-text">
                            &quot;{cp.suggestion.note3}&quot;
                          </p>
                        </div>
                      )}
                      {cp.suggestion?.howToNegotiate && (
                        <div className="border-t border-brand-border pt-3">
                          <p className="mb-1 flex items-center gap-1 text-[0.6875rem] font-semibold uppercase tracking-wider text-brand-amber">
                            <LogOut size={10} aria-hidden="true" />
                            {t('results.az.negotiationTip')}
                          </p>
                          <p className="text-sm italic text-brand-text">
                            {cp.suggestion.howToNegotiate}
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {result.missingElements.length > 0 && (
        <div className="rounded-2xl border border-brand-red/30 bg-brand-red/5 p-6">
          <h3 className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-brand-red">
            <FileX size={12} aria-hidden="true" />
            {t('results.az.missingElements', { count: result.missingElements.length })}
          </h3>
          <div className="space-y-3">
            {result.missingElements.map((el, idx) => (
              <div key={idx} className="flex items-start gap-3">
                <X size={16} className="mt-0.5 flex-shrink-0 text-brand-red" aria-hidden="true" />
                <div className="flex-1">
                  <p className="text-sm font-semibold text-brand-text-bright">{el.element}</p>
                  <p className="mt-0.5 text-xs text-brand-text-dim">{el.implication}</p>
                </div>
                <span className="rounded-lg border border-brand-red/20 bg-brand-red/10 px-2 py-0.5 text-[0.6875rem] font-semibold uppercase text-brand-red">
                  {localizeImportance(el.importance, t)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {(result.closingFormula.regret ||
        result.closingFormula.wishes ||
        result.closingFormula.thanks ||
        result.closingFormula.reason) && (
        <div>
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
            {t('results.az.closing')}
          </h3>
          <div
            className={`grid gap-3 ${
              result.closingFormula.reason ? 'sm:grid-cols-2 lg:grid-cols-4' : 'sm:grid-cols-3'
            }`}
          >
            {[
              {
                label: t('results.az.regret'),
                icon: <Heart size={14} aria-hidden="true" />,
                data: result.closingFormula.regret
              },
              {
                label: t('results.az.wishes'),
                icon: <TrendingUp size={14} aria-hidden="true" />,
                data: result.closingFormula.wishes
              },
              {
                label: t('results.az.thanks'),
                icon: <Gift size={14} aria-hidden="true" />,
                data: result.closingFormula.thanks
              },
              ...(result.closingFormula.reason
                ? [
                    {
                      label: t('results.az.reason'),
                      icon: <LogOut size={14} aria-hidden="true" />,
                      data: result.closingFormula.reason
                    }
                  ]
                : [])
            ].map(({ label: itemLabel, icon, data }) => (
              <div
                key={itemLabel}
                className={`rounded-xl border p-4 ${assessmentColor(data?.assessment ?? null)}`}
              >
                <div className="mb-2 flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
                    {icon}
                    {itemLabel}
                  </div>
                  {assessmentIcon(data?.assessment ?? null)}
                </div>
                {data?.excerpt ? (
                  <p dir="auto" className="text-xs italic text-brand-text">
                    &quot;{data.excerpt}&quot;
                  </p>
                ) : (
                  <p className="text-xs italic text-brand-red">{t('results.az.missing')}</p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {result.summary && (
        <div className="rounded-2xl border border-brand-cyan/20 bg-brand-cyan/5 p-6">
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-brand-cyan">
            {t('results.az.verdict')}
          </h3>
          <p className="leading-relaxed text-brand-text">{result.summary}</p>
        </div>
      )}
    </div>
  )
})
