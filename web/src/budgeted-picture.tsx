import { useEffect, useRef, useState, type ImgHTMLAttributes } from 'react';
import { pictureBudget } from './picture-budget';
import { imageBudget, IMAGE_BUDGET } from '../../runner/src/image-budget';

const downloads = pictureBudget(4);
const decoders = pictureBudget(IMAGE_BUDGET.totalPixels);

export function BudgetedPicture({ src, style, onRefused, ...props }: ImgHTMLAttributes<HTMLImageElement> & { onRefused?: () => void }) {
  const element = useRef<HTMLImageElement>(null);
  const refused = useRef(onRefused);
  useEffect(() => { refused.current = onRefused; }, [onRefused]);
  const [checked, setChecked] = useState<{ source: string; url: string }>();
  const [loaded, setLoaded] = useState<string>();
  const [geometry, setGeometry] = useState<{ source: string; width: number; height: number }>();
  useEffect(() => {
    const img = element.current;
    if (!img || !src) return;
    let stop: (() => void) | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) { stop?.(); stop = undefined; return; }
      if (stop) return;
      const key = {};
      const abort = new AbortController();
      let url: string | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      let stopped = false;
      // Given up only when no bytes come for a while: a whole-file limit
      // cut off every big screenshot on a slow phone, and nothing tried again.
      const waitForBytes = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { timedOut = true; abort.abort(); }, 15_000);
      };
      stop = () => {
        stopped = true;
        abort.abort(); clearTimeout(timer); downloads.hide(key); decoders.hide(key);
        if (url) URL.revokeObjectURL(url);
        setChecked(undefined);
      };
      downloads.show(key, (active) => {
        if (!active || abort.signal.aborted) return;
        waitForBytes();
        void (async () => {
          const res = await fetch(src, { signal: abort.signal, redirect: 'error', referrerPolicy: 'no-referrer' });
          const max = 10 * 1024 * 1024;
          if (!res.ok || Number(res.headers.get('content-length')) > max || !res.body) throw new Error('Picture unavailable');
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let size = 0;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              waitForBytes();
              size += value.byteLength;
              if (size > max || abort.signal.aborted) throw new Error('Picture exceeds the byte budget');
              chunks.push(value);
            }
          } finally { void reader.cancel().catch(() => undefined); }
          const bytes = new Uint8Array(size);
          let at = 0;
          for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
          const image = imageBudget(bytes);
          if (!image || abort.signal.aborted) throw new Error('Picture exceeds the decode budget');
          if (!decoders.take(key, (allowed) => {
            if (!allowed || abort.signal.aborted) return;
            url = URL.createObjectURL(new Blob([bytes], { type: image.mediaType }));
            setChecked({ source: src, url });
            downloads.hide(key);
          }, image.decodedPixels)) throw new Error('Picture exceeds available decoded memory');
        })().catch(() => { downloads.hide(key); if (!stopped && (!abort.signal.aborted || timedOut)) refused.current?.(); }).finally(() => clearTimeout(timer));
      });
    }, { rootMargin: '100px' });
    observer.observe(img);
    return () => { observer.disconnect(); stop?.(); };
  }, [src]);
  const held = geometry?.source === src && checked?.url !== loaded ? geometry : undefined;
  return <img {...props} data-picture-source={src} ref={element} src={checked?.source === src ? checked?.url : undefined} decoding="async" onLoad={(event) => {
    const img = event.currentTarget;
    if (img.currentSrc !== checked?.url) return;
    const rect = img.getBoundingClientRect();
    setGeometry({ source: src ?? '', width: rect.width, height: rect.height });
    setLoaded(img.currentSrc);
    props.onLoad?.(event);
  }} style={{ minWidth: props.width ?? 64, minHeight: props.height ?? 64, ...(held ? { width: held.width, height: held.height } : {}), ...style }} />;
}
