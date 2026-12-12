import { memo, useState } from 'react'
import {
  FileText,
  Calendar,
  AlertTriangle,
  Check,
  CheckSquare,
  Info,
  ShieldAlert
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { SummaryResult, ActionItem } from '@/lib/parse-analysis'

interface Props {
  result: SummaryResult
}

function priorityColor(priority?: ActionItem['priority']): string {
  if (!priority) return 'border-brand-border text-brand-text-dim bg-brand-card/40'
  const lower = priority.toLowerCase()
  if (lower === 'hoch' || lower === 'high')
    return 'border-brand-red/30 text-brand-red bg-brand-red/5'
  if (lower === 'mittel' || lower === 'medium')
    return 'border-brand-amber/30 text-brand-amber bg-brand-amber/5'
  return 'border-brand-text-dim/30 text-brand-text-dim bg-brand-card/40'
}

function priorityKey(
  priority: ActionItem['priority']
): 'severity.high' | 'severity.medium' | 'severity.low' {
  const lower = (priority ?? '').toLowerCase()
  if (lower === 'hoch' || lower === 'high') return 'severity.high'
  if (lower === 'mittel' || lower === 'medium') return 'severity.medium'
  return 'severity.low'
}

export const SummaryView = memo(function SummaryView({ result }: Props) {
  const { t } = useTranslation()
  const [checked, setChecked] = useState<Set<number>>(() => new Set())

  const toggleChecked = (idx: number): void => {
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(idx)) next.delete(idx)
      else next.add(idx)
      return next
    })
  }
  return (
    <div className="space-y-6">
      {/* Phishing warning - shown prominently at the top if detected */}
      {result.phishingWarning && (
        <div className="rounded-2xl border border-brand-red/40 bg-brand-red/10 p-5">
          <div className="mb-2 flex items-center gap-2">
            <ShieldAlert size={18} className="text-brand-red" aria-hidden="true" />
            <h3 className="text-sm font-bold uppercase tracking-wider text-brand-red">
              {t('results.summary.phishingTitle')}
            </h3>
          </div>
          <p className="text-sm text-brand-text">{result.phishingWarning}</p>
          <p className="mt-2 text-xs text-brand-text-dim">{t('results.summary.phishingHint')}</p>
        </div>
      )}

      {/* Hero - Dokumenttyp */}
      <div className="rounded-2xl border border-brand-border bg-brand-card/40 p-6">
        <div className="flex items-start gap-4">
          <div className="flex h-14 w-14 flex-shrink-0 items-center justify-center rounded-xl bg-brand-cyan/10 text-brand-cyan">
            <FileText size={24} />
          </div>
          <div className="flex-1">
            <p className="text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
              {t('results.summary.documentType')}
            </p>
            <h2 className="text-xl font-bold text-brand-text-bright">{result.documentType}</h2>
            {result.title && <p className="mt-1 text-sm text-brand-text-dim">{result.title}</p>}
          </div>
        </div>
      </div>

      {/* Key Facts */}
      {result.keyFacts.length > 0 && (
        <div className="rounded-2xl border border-brand-border bg-brand-card/40 p-6">
          <h3 className="mb-4 text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
            {t('results.summary.keyFacts')}
          </h3>
          <div className="space-y-2">
            {result.keyFacts.map((fact, idx) => (
              <div
                key={idx}
                className="flex items-start gap-3 rounded-lg border border-brand-border/60 bg-brand-darker/40 px-4 py-2.5"
              >
                <span className="w-32 flex-shrink-0 text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
                  {fact.label}
                </span>
                <span className="text-sm text-brand-text">{fact.value}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Key Points */}
      {result.keyPoints.length > 0 && (
        <div className="rounded-2xl border border-brand-border bg-brand-card/40 p-6">
          <h3 className="mb-4 text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
            {t('results.summary.keyPoints')}
          </h3>
          <ul className="space-y-2">
            {result.keyPoints.map((point, idx) => (
              <li key={idx} className="flex items-start gap-2 text-sm text-brand-text">
                <span className="mt-1.5 h-1.5 w-1.5 flex-shrink-0 rounded-full bg-brand-cyan" />
                <span className="leading-relaxed">{point}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Summary Text */}
      {result.summary && (
        <div className="rounded-2xl border border-brand-cyan/20 bg-brand-cyan/5 p-6">
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-brand-cyan">
            {t('results.summary.summary')}
          </h3>
          <p className="leading-relaxed text-brand-text">{result.summary}</p>
        </div>
      )}

      {/* Action Items */}
      {result.actionItems.length > 0 && (
        <div className="rounded-2xl border border-brand-amber/20 bg-brand-amber/5 p-6">
          <h3 className="mb-4 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-brand-amber">
            <CheckSquare size={12} aria-hidden="true" />
            {t('results.summary.actionItems')}
          </h3>
          <ul className="space-y-2">
            {result.actionItems.map((item, idx) => {
              const isChecked = checked.has(idx)
              return (
                <li key={idx}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isChecked}
                    onClick={() => toggleChecked(idx)}
                    className="flex w-full items-start gap-3 rounded-xl border border-brand-border bg-brand-darker/40 p-3 text-start transition-colors hover:border-brand-amber/40"
                  >
                    <span
                      aria-hidden="true"
                      className={`mt-0.5 flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border ${
                        isChecked
                          ? 'border-brand-green bg-brand-green/20 text-brand-green'
                          : 'border-brand-amber/50'
                      }`}
                    >
                      {isChecked && <Check size={12} />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span
                        className={`block text-sm ${
                          isChecked ? 'text-brand-text-dim line-through' : 'text-brand-text'
                        }`}
                      >
                        {item.text}
                      </span>
                      {(item.priority || item.deadline) && (
                        <span className="mt-1 flex flex-wrap items-center gap-2">
                          {item.priority && (
                            <span
                              className={`rounded-lg border px-2 py-0.5 text-[0.6875rem] font-semibold uppercase ${priorityColor(item.priority)}`}
                            >
                              {t(priorityKey(item.priority))}
                            </span>
                          )}
                          {item.deadline && (
                            <span className="inline-flex items-center gap-1 text-xs text-brand-text-dim">
                              <Calendar size={10} aria-hidden="true" />
                              {item.deadline}
                            </span>
                          )}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {/* Observations */}
      {result.observations.length > 0 && (
        <div className="rounded-2xl border border-brand-border bg-brand-card/40 p-6">
          <h3 className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-brand-text-dim">
            <Info size={12} aria-hidden="true" />
            {t('results.summary.observations')}
          </h3>
          <ul className="space-y-2">
            {result.observations.map((obs, idx) => (
              <li key={idx} className="flex items-start gap-2 text-sm text-brand-text-dim">
                <AlertTriangle size={12} className="mt-0.5 flex-shrink-0 text-brand-amber" />
                <span className="leading-relaxed">{obs}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
})
