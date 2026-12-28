import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { cpSync, createReadStream, existsSync, statSync } from 'node:fs'
import { join, normalize, resolve } from 'node:path'

// pdf.js loads these at runtime (not bundled): fonts that a PDF doesn't embed,
// CJK character maps, ICC profiles, and the JBIG2 / JPEG 2000 image decoders
// that scanned papers use. Without them such pages render blank.
const PDFJS_ASSETS = ['cmaps', 'standard_fonts', 'wasm', 'iccs']
const pdfjsDir = resolve(__dirname, 'node_modules/pdfjs-dist')

function pdfjsAssets() {
  let outDir = ''
  return {
    name: 'pdfjs-assets',
    configResolved(config: { build: { outDir: string }; root: string }) {
      outDir = resolve(config.root, config.build.outDir)
    },
    writeBundle() {
      for (const d of PDFJS_ASSETS) cpSync(join(pdfjsDir, d), join(outDir, 'pdfjs', d), { recursive: true })
    },
    configureServer(server: { middlewares: { use: (path: string, fn: (req: { url?: string }, res: NodeJS.WritableStream & { setHeader: (k: string, v: string) => void }, next: () => void) => void) => void } }) {
      server.middlewares.use('/library/pdfjs', (req, res, next) => {
        const file = join(pdfjsDir, normalize(decodeURIComponent((req.url || '').split('?')[0])))
        if (!file.startsWith(pdfjsDir) || !existsSync(file) || !statSync(file).isFile()) return next()
        if (file.endsWith('.wasm')) res.setHeader('Content-Type', 'application/wasm')
        createReadStream(file).pipe(res)
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), pdfjsAssets()],
  base: '/library/',
  build: {
    outDir: '../htdocs/library',
    emptyOutDir: true,
  },
  server: {
    proxy: {
      '/users': 'http://localhost:8080',
      '/groups': 'http://localhost:8080',
      '/keys': 'http://localhost:8080',
      '/admin.php': 'http://localhost:8080',
      '/library-auth.php': 'http://localhost:8080',
    }
  }
})
