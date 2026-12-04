import { useEffect, useRef, useState } from 'react';
import { useConvex } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';

type Preview = FunctionReturnType<typeof api.phone.sharedPreviews>[number];

export function SharedPreviews({ token, threadId, close }: { token: string; threadId: string; close: () => void }) {
  const convex = useConvex();
  const dialog = useRef<HTMLDialogElement>(null);
  const [files, setFiles] = useState<Preview[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [selected, select] = useState<Preview>();
  const [text, setText] = useState<string>();
  const [previewFailed, setPreviewFailed] = useState(false);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    let active = true;
    void convex.query(api.phone.sharedPreviews, { token, threadId }).then(
      (rows) => { if (active) setFiles(rows); },
      () => { if (active) setLoadFailed(true); },
    );
    return () => { active = false; };
  }, [convex, token, threadId]);
  useEffect(() => {
    if (selected?.mediaType !== 'text/plain') return;
    const controller = new AbortController();
    void fetch(selected.url, { signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
      .then((response) => {
        if (!response.ok) throw new Error('Preview unavailable');
        return response.text();
      })
      .then(
        (data) => { if (!controller.signal.aborted) setText(data); },
        () => { if (!controller.signal.aborted) setPreviewFailed(true); },
      );
    return () => controller.abort();
  }, [selected]);

  return (
    <dialog className="shared-previews" ref={dialog} onClose={close} aria-labelledby="shared-previews-title">
      <header>
        <h2 id="shared-previews-title">{selected?.name ?? 'Shared previews'}</h2>
        <button className="btn" onClick={() => dialog.current?.close()}>Close</button>
      </header>
      {selected ? (
        <>
          <button className="btn plain" onClick={() => select(undefined)}>Back to files</button>
          {previewFailed ? <p role="status">This preview couldn’t be opened.</p>
            : selected.mediaType === 'text/plain' ? (text === undefined ? <p role="status">Loading…</p> : <pre>{text}</pre>)
            : <img src={selected.url} alt={selected.name} referrerPolicy="no-referrer" onError={() => setPreviewFailed(true)} />}
        </>
      ) : loadFailed ? (
        <p role="status">Shared previews are unavailable. Check your connection and Threadbear backend version.</p>
      ) : files === undefined ? (
        <p role="status">Loading…</p>
      ) : files.length === 0 ? (
        <p>No files have been shared with this thread.</p>
      ) : (
        <ul>
          {files.map((file) => (
            <li key={file.id}>
              <button className="btn plain" onClick={() => { setText(undefined); setPreviewFailed(false); select(file); }}>
                {file.name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </dialog>
  );
}
