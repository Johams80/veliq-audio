import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { APP_CONFIG } from './src/config/app.config';

/**
 * Cross-origin isolation (COOP + COEP) is required for SharedArrayBuffer, which
 * VELIQ uses for lock-free worklet → UI telemetry. Without these headers the
 * engine falls back to MessagePort batching + AnalyserNode and reports that
 * honestly in the capability registry.
 */
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

const SONGS_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), 'songs-artifacts');
const AUDIO_EXT = new Set(APP_CONFIG.audio.supportedExtensions.map((e) => `.${e.toLowerCase()}`));
const MIME: Record<string, string> = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.aif': 'audio/aiff', '.aiff': 'audio/aiff' };

function listSongs(dir: string, depth = 0): string[] {
  if (depth > 4 || !existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.')) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...listSongs(p, depth + 1));
    else if (AUDIO_EXT.has(extname(name).toLowerCase())) out.push(relative(SONGS_DIR, p).split(sep).join('/'));
  }
  return out.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/**
 * Dev server only (`npm run dev`): serves ./songs-artifacts so the app can load
 * test songs without the file picker (Settings → System → "Load test songs").
 * Never part of a production build; the folder is git-ignored.
 */
function devSongs(): Plugin {
  return {
    name: 'veliq-dev-songs',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__dev-songs', (req, res) => {
        const url = decodeURIComponent((req.url ?? '/').split('?')[0]);
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        if (url === '/' || url === '/list') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ folder: 'songs-artifacts', exists: existsSync(SONGS_DIR), files: listSongs(SONGS_DIR).map((path) => ({ path, size: statSync(join(SONGS_DIR, path)).size })) }));
          return;
        }
        const file = resolve(SONGS_DIR, '.' + url);
        if (!file.startsWith(SONGS_DIR + sep) || !existsSync(file) || !AUDIO_EXT.has(extname(file).toLowerCase())) {
          res.statusCode = 404;
          res.end('not found');
          return;
        }
        res.setHeader('Content-Type', MIME[extname(file).toLowerCase()] ?? 'application/octet-stream');
        res.setHeader('Content-Length', String(statSync(file).size));
        createReadStream(file).pipe(res);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), devSongs()],
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders },
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
});
