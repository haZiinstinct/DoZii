import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChatMessage } from '@shared/types'
import { useStreamingInvocation } from '@/hooks/useStreamingInvocation'
import { logRejection } from '@/lib/log-rejection'

export type ChatState =
  | { kind: 'idle' }
  | { kind: 'streaming'; buffer: string }
  | { kind: 'error'; message: string }

/**
 * Nachgespraech zu einem Dokument: Verlauf laden, Frage senden (gestreamt),
 * stoppen, leeren. Chunks werden pro Animation-Frame gebuendelt, damit schnelle
 * GPU-Streams keine 60+ React-Renders pro Sekunde ausloesen.
 */
export function useAnalysisChat(docId: string | null) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [chat, setChat] = useState<ChatState>({ kind: 'idle' })
  const stream = useStreamingInvocation<ChatMessage | null>(window.api.chat)

  const activeDocIdRef = useRef<string | null>(docId)
  const pendingChunkRef = useRef('')
  const rafRef = useRef<number | null>(null)
  const isStreamingRef = useRef(false)

  const cancelPendingRaf = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    pendingChunkRef.current = ''
  }, [])

  // Verlauf laden und laufenden Stream bei Dokumentwechsel sauber zuruecksetzen
  useEffect(() => {
    activeDocIdRef.current = docId
    isStreamingRef.current = false
    cancelPendingRaf()
    void stream.abort()
    stream.cleanup()
    setChat({ kind: 'idle' })
    setMessages([])

    if (!docId) return
    let cancelled = false
    window.api.chat
      .getHistory(docId)
      .then((history) => {
        if (!cancelled) setMessages(history)
      })
      .catch(logRejection('useAnalysisChat', 'chat.getHistory'))
    return () => {
      cancelled = true
    }
  }, [docId, stream, cancelPendingRaf])

  useEffect(() => cancelPendingRaf, [cancelPendingRaf])

  const send = useCallback(
    async (rawText: string) => {
      const userText = rawText.trim()
      if (!docId || !userText || isStreamingRef.current) return

      const targetDocId = docId
      isStreamingRef.current = true
      cancelPendingRaf()
      setChat({ kind: 'streaming', buffer: '' })

      const tempUserMsg: ChatMessage = {
        id: `tmp-${Date.now()}`,
        documentId: targetDocId,
        role: 'user',
        content: userText,
        modelUsed: null,
        createdAt: new Date().toISOString()
      }
      setMessages((prev) => [...prev, tempUserMsg])

      const flushChunks = (): void => {
        rafRef.current = null
        const chunk = pendingChunkRef.current
        if (!chunk) return
        pendingChunkRef.current = ''
        setChat((s) => (s.kind === 'streaming' ? { ...s, buffer: s.buffer + chunk } : s))
      }

      await stream.run((runId) => window.api.chat.send(targetDocId, userText, runId), {
        onChunk: (chunk) => {
          pendingChunkRef.current += chunk
          if (rafRef.current === null) {
            rafRef.current = requestAnimationFrame(flushChunks)
          }
        },
        onReset: () => {
          cancelPendingRaf()
          setChat((s) => (s.kind === 'streaming' ? { ...s, buffer: '' } : s))
        },
        onComplete: (assistantMsg) => {
          isStreamingRef.current = false
          cancelPendingRaf()
          if (activeDocIdRef.current !== targetDocId) return
          if (assistantMsg) {
            // Antwort direkt anhaengen, damit kein Flackern entsteht, waehrend
            // die DB-Historie im Hintergrund die echten IDs nachzieht.
            setMessages((prev) => [...prev, assistantMsg])
          } else {
            // Leerer Abbruch vor dem ersten Token: optimistische Frage wieder entfernen.
            setMessages((prev) => prev.filter((m) => m.id !== tempUserMsg.id))
          }
          setChat({ kind: 'idle' })
          window.api.chat
            .getHistory(targetDocId)
            .then((history) => {
              if (activeDocIdRef.current === targetDocId) setMessages(history)
            })
            .catch(logRejection('useAnalysisChat', 'chat.getHistory'))
        },
        onError: (err) => {
          isStreamingRef.current = false
          cancelPendingRaf()
          if (activeDocIdRef.current !== targetDocId) return
          setChat({ kind: 'error', message: err })
          setMessages((prev) => prev.filter((m) => m.id !== tempUserMsg.id))
        }
      })
    },
    [docId, stream, cancelPendingRaf]
  )

  const stop = useCallback(() => {
    void stream.abort()
  }, [stream])

  const clear = useCallback(async () => {
    if (!docId) return
    cancelPendingRaf()
    if (isStreamingRef.current) {
      isStreamingRef.current = false
      await stream.abort()
      stream.cleanup()
      setChat({ kind: 'idle' })
    }
    try {
      await window.api.chat.clearHistory(docId)
      setMessages([])
    } catch (err) {
      logRejection('useAnalysisChat', 'chat.clearHistory')(err)
    }
  }, [docId, stream, cancelPendingRaf])

  return { messages, chat, send, stop, clear }
}
