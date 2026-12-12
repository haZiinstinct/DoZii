import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// ESM-only packages that must be bundled (not externalized).
// WICHTIG: tesseract.js ist CommonJS und startet einen Node-worker_thread ueber
// __dirname-relativen Pfad (worker-script/node/index.js) - Bundeln wuerde den
// Worker-Pfad in out/main/ kaputtmachen und jeden OCR-Import aufhaengen.
const esmPackages = ['electron-store', 'conf', 'unpdf', 'ollama']

/**
 * Verschaerft die CSP in index.html fuer den Build. In Production laedt die App
 * per file:// - dafuer gibt es keine HTTP-Kopfzeilen, die CSP aus
 * onHeadersReceived greift also nicht, sondern nur dieses Meta-Tag. Dev braucht
 * 'unsafe-inline' (Vite-HMR); im Build hat es nichts zu suchen. Ollama spricht
 * nur der Hauptprozess an, der Renderer braucht keine Verbindung dorthin.
 *
 * Findet das Plugin die erwarteten Stellen nicht, bricht der Build ab - sonst
 * wuerde eine geaenderte index.html die Verschaerfung still aushebeln.
 */
function productionCsp(): Plugin {
  const rules: Array<[string, string]> = [
    ["script-src 'self' 'unsafe-inline'", "script-src 'self'"],
    ["connect-src 'self' http://localhost:11434", "connect-src 'self'"]
  ]
  return {
    name: 'dozii-production-csp',
    apply: 'build',
    transformIndexHtml(html) {
      let out = html
      for (const [from, to] of rules) {
        if (!out.includes(from)) throw new Error(`CSP in index.html: "${from}" nicht gefunden`)
        out = out.replace(from, to)
      }
      return out
    }
  }
}

export default defineConfig({
  main: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    },
    build: {
      externalizeDeps: {
        exclude: esmPackages
      }
    }
  },
  preload: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    },
    build: {
      externalizeDeps: true
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@': resolve('src/renderer'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [react(), tailwindcss(), productionCsp()],
    // Kein publicDir: der Renderer braucht aus resources/ nur die Schriften,
    // und die bindet globals.css direkt ein (Vite haengt sie gehasht an).
    // Frueher landete so der ganze Ordner samt Tesseract-Daten in out/renderer.
    publicDir: false,
    build: {
      rollupOptions: {
        output: {
          // Vendor-Chunks getrennt halten: React + Icons aendern sich selten,
          // bleiben so ueber App-Updates cachebar; Seiten werden via React.lazy
          // ohnehin in eigene Chunks gesplittet.
          //
          // Wichtig als Funktion statt Objekt: das Objekt-Mapping liess
          // `react/jsx-runtime` in den `markdown`-Chunk rutschen, sodass
          // index.html beim Start 374 KB Markdown-Parser vorlud, obwohl nur
          // AnalysisPage ihn braucht.
          manualChunks(id) {
            const norm = id.replace(/\\/g, '/')
            if (
              norm.includes('/node_modules/react/') ||
              norm.includes('/node_modules/react-dom/') ||
              norm.includes('/node_modules/scheduler/') ||
              norm.includes('/node_modules/react-router/') ||
              norm.includes('/node_modules/react-router-dom/')
            ) {
              return 'react'
            }
            if (norm.includes('/node_modules/lucide-react/')) {
              return 'icons'
            }
            if (
              norm.includes('/node_modules/react-markdown/') ||
              norm.includes('/node_modules/remark-') ||
              norm.includes('/node_modules/rehype-') ||
              norm.includes('/node_modules/unified/') ||
              norm.includes('/node_modules/micromark') ||
              norm.includes('/node_modules/mdast') ||
              norm.includes('/node_modules/hast') ||
              norm.includes('/node_modules/unist')
            ) {
              return 'markdown'
            }
            return undefined
          }
        }
      }
    }
  }
})
