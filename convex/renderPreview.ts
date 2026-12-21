"use node";
// The renderer receives only plain text. The bear and fonts always come
// from this deployment's static files, never the uploaded page.
import { v } from 'convex/values';
import { internalAction } from './_generated/server.js';
import { drawPreview, type Artwork } from './drawPreview.ts';

let artwork: Promise<Artwork> | undefined;

async function fetchArtwork(): Promise<Artwork> {
  const site = process.env.CONVEX_SITE_URL;
  async function fetchAsset(path: string) {
    const response = await fetch(new URL(path, site), { signal: AbortSignal.timeout(6000) });
    if (!response.ok) throw new Error(`Preview asset ${path} returned ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }
  const [icon, ...fontBuffers] = await Promise.all([
    '/icon.png', '/fonts/allo/Allo-Bold.otf', '/fonts/allo/Allo-Regular.otf', '/fonts/Caveat-Bold.ttf',
  ].map(fetchAsset));
  return { icon, fontBuffers };
}

export const renderPreviewImage = internalAction({
  args: { title: v.string(), description: v.string() },
  returns: v.bytes(),
  handler: async (_ctx, text): Promise<ArrayBuffer> => {
    artwork ??= fetchArtwork().catch((error: unknown) => {
      artwork = undefined;
      throw error;
    });
    return drawPreview(text, await artwork);
  },
});
