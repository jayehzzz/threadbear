import { defineConfig, type Plugin, type UserConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import fs from 'node:fs';

// One of the app's embedded documents (the comparison board, the review
// pane), built as a single standalone HTML file in desktop/gpui/assets with
// its JS and CSS inlined, so Rust (and later iOS/Windows/Android) can embed
// it with zero external build assets.
function singleFileBundle(entry: string, target: string): Plugin {
  return {
    name: 'threadbear-singlefile',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const htmlKey = Object.keys(bundle).find((k) => k.endsWith('.html'));
      if (!htmlKey) return;
      const htmlAsset = bundle[htmlKey];
      if (!htmlAsset || htmlAsset.type !== 'asset' || typeof htmlAsset.source !== 'string') return;
      let html = htmlAsset.source;
      for (const [fileName, item] of Object.entries(bundle)) {
        if (fileName === htmlKey) continue;
        if (item.type === 'chunk' && fileName.endsWith('.js')) {
          const escaped = item.code.replace(/<\/script/gi, '<\\/script');
          const re = new RegExp(`<script[^>]*src=["'][^"']*${escapeRegExp(fileName)}["'][^>]*></script>`, 'i');
          html = html.replace(re, () => `<script type="module">${escaped}</script>`);
          delete bundle[fileName];
        } else if (item.type === 'asset' && fileName.endsWith('.css') && typeof item.source === 'string') {
          const css = item.source.replace(/<\/style/gi, '<\\/style');
          const re = new RegExp(`<link[^>]*href=["'][^"']*${escapeRegExp(fileName)}["'][^>]*>`, 'i');
          html = html.replace(re, () => `<style>${css}</style>`);
          delete bundle[fileName];
        }
      }
      htmlAsset.source = html;
    },
    closeBundle() {
      const outDir = path.resolve(import.meta.dirname, '../desktop/gpui/assets');
      const built = path.join(outDir, entry);
      if (fs.existsSync(built)) {
        fs.renameSync(built, path.join(outDir, target));
      }
    },
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `entry` is the HTML file beside this one; `target` its name in desktop/gpui/assets. */
export function singleFileConfig(entry: string, target: string): UserConfig {
  return defineConfig({
    root: path.resolve(import.meta.dirname),
    base: './',
    plugins: [react(), singleFileBundle(entry, target)],
    publicDir: false,
    build: {
      outDir: path.resolve(import.meta.dirname, '../desktop/gpui/assets'),
      emptyOutDir: false,
      assetsInlineLimit: 100_000_000,
      cssCodeSplit: false,
      rollupOptions: {
        input: path.resolve(import.meta.dirname, entry),
        output: {
          codeSplitting: false,
        },
      },
    },
  });
}
