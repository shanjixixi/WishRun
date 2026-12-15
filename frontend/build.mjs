// Build pipeline for infinite-code standalone workbench frontend (React 19 + esbuild -> ../web/dist/).
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { WORKBENCH_NAME, WORKBENCH_SLOGAN } from './src/lib/brand.js'
import { DEFAULT_PALETTE, LEGACY_PALETTE_ALIASES, PALETTES, PALETTE_STORAGE_KEY } from './src/lib/theme.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = resolve(HERE, '../web/dist')
const WATCH = process.argv.includes('--watch')

mkdirSync(OUT_DIR, { recursive: true })

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>${WORKBENCH_NAME} · ${WORKBENCH_SLOGAN}</title>
  <link rel="icon" href="/web/logo.svg" type="image/svg+xml" />
  <script>
    (function () {
      try {
        var key = 'infinite-code:theme';
        var params = new URLSearchParams(window.location.search);
        var q = params.get('theme');
        var stored = window.localStorage.getItem(key);
        var pref = (q === 'light' || q === 'dark' || q === 'system')
          ? q
          : ((stored === 'light' || stored === 'dark' || stored === 'system') ? stored : 'system');
        if (q === 'light' || q === 'dark' || q === 'system') {
          try { window.localStorage.setItem(key, q); } catch (_) {}
        }
        var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        var resolved = pref === 'system' ? (prefersDark ? 'dark' : 'light') : pref;
        var root = document.documentElement;
        root.dataset.theme = resolved;
        root.dataset.scheme = resolved;
        root.dataset.themePref = pref;
        root.style.colorScheme = resolved;
        if (resolved === 'dark') root.classList.add('dark');
        else root.classList.remove('dark');
      } catch (_) {}
      try {
        var palettes = ${JSON.stringify(PALETTES.map(p => p.id))};
        var aliases = ${JSON.stringify(LEGACY_PALETTE_ALIASES)};
        var storedPalette = window.localStorage.getItem(${JSON.stringify(PALETTE_STORAGE_KEY)});
        var resolvedPalette = palettes.indexOf(storedPalette) >= 0
          ? storedPalette
          : (storedPalette && Object.prototype.hasOwnProperty.call(aliases, storedPalette) ? aliases[storedPalette] : ${JSON.stringify(DEFAULT_PALETTE)});
        document.documentElement.dataset.palette = resolvedPalette;
      } catch (_) {
        document.documentElement.dataset.palette = ${JSON.stringify(DEFAULT_PALETTE)};
      }
    })();
  </script>
  <link rel="stylesheet" href="/dist/app.css" />
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/dist/app.js"></script>
</body>
</html>
`

writeFileSync(resolve(OUT_DIR, 'index.html'), INDEX_HTML, 'utf8')

const buildOptions = {
  entryPoints: [resolve(HERE, 'src/main.jsx')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022', 'chrome115', 'safari16', 'firefox115'],
  jsx: 'automatic',
  outfile: resolve(OUT_DIR, 'app.js'),
  minify: !WATCH,
  sourcemap: false,
  legalComments: 'none',
  define: {
    'process.env.NODE_ENV': WATCH ? '"development"' : '"production"',
  },
  loader: {
    '.css': 'css',
    '.svg': 'dataurl',
  },
}

if (WATCH) {
  const ctx = await esbuild.context(buildOptions)
  await ctx.watch()
  console.log('[build:web] watching frontend/src -> web/dist/')
} else {
  const result = await esbuild.build({ ...buildOptions, metafile: true })
  const outputs = Object.entries(result.metafile?.outputs || {}).map(([file, info]) => {
    const kb = (info.bytes / 1024).toFixed(1)
    return `${file.split('/').slice(-2).join('/')} (${kb} KB)`
  })
  console.log(`[build:web] built: ${outputs.join(', ')}, web/dist/index.html`)
}
