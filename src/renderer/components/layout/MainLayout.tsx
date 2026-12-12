import { useEffect, useState } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { CustomTitlebar } from './CustomTitlebar'
import { Sidebar } from './Sidebar'
import { CommandPalette } from '../CommandPalette'
import { UpdateToast } from '../UpdateToast'
import { ErrorBoundary } from '../ErrorBoundary'

export function MainLayout() {
  const location = useLocation()
  const [paletteOpen, setPaletteOpen] = useState(false)

  // Global keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey
      // Ctrl+K / Cmd+K: command palette
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((p) => !p)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-brand-dark">
      <CustomTitlebar />
      <div className="flex flex-1 overflow-hidden">
        <Sidebar />
        <main className="flex-1 overflow-y-auto p-6 sm:p-8">
          <ErrorBoundary resetKey={`${location.pathname}${location.search}`}>
            <Outlet />
          </ErrorBoundary>
        </main>
      </div>
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
      <UpdateToast />
    </div>
  )
}
