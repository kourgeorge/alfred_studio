import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { emptyState, type Draft, type State } from '../lib/state.ts';
import { ActivityPage } from './pages/ActivityPage.tsx';
import { connect, disconnect, dispatch, readState, resume, signOut } from './api.ts';
import { Create, publishOutcome, uploadedMedia } from './pages/Create.tsx';
import { demoCommand, demoState } from './lib/demo.ts';
import { SchedulePage } from './pages/SchedulePage.tsx';
import { Settings } from './pages/Settings.tsx';
import { Icon } from './components/icons.tsx';
import { ProgressOverlay } from './components/ProgressOverlay.tsx';
import { explainError, type Explained } from './lib/errors.ts';
import { applyLocale, setLocale, sourceMessage, t, type Language } from './i18n/i18n.ts';
import { Layout, PAGES, studioProfile, type Page } from './components/Layout.tsx';
import { Login } from './pages/Login.tsx';
import { Overview } from './pages/Overview.tsx';
import { StudioContext, type DraftEdit, type SettingsMemory, type ModalContent, type Pending, type SettingsIntent, type Studio, type UploadJob } from './lib/studio.ts';
import { confirmLeave, hasUnsavedEdits } from './components/unsavedGuard.ts';
import { downloadUpload } from './lib/uploads.ts';
import { sourceUrl } from './lib/utils.ts';

/** What a save belongs to, so Settings can drop its unsaved edit once the save works. */
const scopeOf = (payload: Record<string, unknown>): string | null => {
  const text = (value: unknown) => typeof value === 'string' ? value : null;
  return payload.action === 'save_prompt' ? text(payload.type) : payload.action === 'save_post_type' || payload.action === 'delete_post_type' ? text(payload.post_type_id) : null;
};

const readRoute = (): Page => {
  const hash = location.hash.slice(1).split('?')[0] ?? '';
  return (PAGES as readonly string[]).includes(hash) ? hash as Page : 'overview';
};

function Dialog({ modal, onClose, children }: { modal: ModalContent; onClose: () => void; children?: ReactNode }): ReactElement {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof el.showModal === 'function') el.showModal(); else el.setAttribute('open', '');
    const cancel = (event: Event) => { event.preventDefault(); onClose(); };
    el.addEventListener('cancel', cancel);
    return () => el.removeEventListener('cancel', cancel);
  }, [onClose]);
  return (
    <dialog id="studio-dialog" ref={ref}>
      <div className="modal-heading"><div><h2>{modal.title}</h2><p>{modal.description}</p></div>
        <button className="icon-btn" data-action="close-modal" aria-label={t('Close dialog')} onClick={onClose}><Icon name="close" /></button></div>
      <div className="modal-body">{modal.body}</div>
      {children}
    </dialog>
  );
}

export function App(): ReactElement {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [signedIn, setSignedIn] = useState(false);
  // While the page asks whether the browser is still signed in, neither the login screen nor the studio shows.
  const [checking, setChecking] = useState(true);
  const [demo, setDemo] = useState(false);
  const [state, setState] = useState<State>(() => emptyState());
  const [page, setPage] = useState<Page>(readRoute);
  const [pending, setPendingState] = useState<Pending | null>(null);
  const [uploading, setUploadingState] = useState<UploadJob | null>(null);
  const [selectedDraft, selectDraft] = useState<string | null>(null);
  const [edits, setEdits] = useState<Record<string, DraftEdit>>({});
  const [modal, setModal] = useState<ModalContent | null>(null);
  const [seed, setSeed] = useState({ type: 'image', nonce: 0 });
  // A success message fades by itself. A problem stays until it is dismissed (or, for a failed refresh, until a refresh works).
  const [toastState, setToastState] = useState<{ message: string } | null>(null);
  const [errorState, setErrorState] = useState<{ error: Explained; retry?: () => void; source: string } | null>(null);

  const working = Boolean(pending);
  // Disabled buttons show the "wait" cursor only while a request is running.
  useEffect(() => { document.documentElement.classList.toggle('is-busy', working); return () => document.documentElement.classList.remove('is-busy'); }, [working]);
  const pendingRef = useRef<Pending | null>(null);
  const uploadingRef = useRef<UploadJob | null>(null);
  const signedInRef = useRef(false);
  const demoRef = useRef(false);
  const stateRef = useRef(state);
  stateRef.current = state;
  const editsRef = useRef(edits);
  editsRef.current = edits;
  const pageRef = useRef(page);
  pageRef.current = page;
  const intent = useRef<SettingsIntent | null>(null);
  const settingsMemory = useRef<SettingsMemory>({});
  const polling = useRef(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mediaRequest = useRef<AbortController | null>(null);

  const setPending = (value: Pending | null) => { pendingRef.current = value; setPendingState(value); };
  const setUploading = useCallback((job: UploadJob | null) => { uploadingRef.current = job; setUploadingState(job); }, []);
  const fail = useCallback((error: unknown, retry?: () => void, source = 'action') => {
    const explained = explainError(error);
    setErrorState({ error: explained, source, ...(explained.network && retry ? { retry } : {}) });
  }, []);
  const toast = useCallback((message: string, error = false) => {
    if (error) { fail(new Error(message)); return; }
    setToastState({ message });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastState(null), 6500);
  }, [fail]);
  const closeModal = useCallback(() => { mediaRequest.current?.abort(); mediaRequest.current = null; setModal(null); }, []);
  const openModal = useCallback((content: ModalContent) => { mediaRequest.current?.abort(); setModal(content); }, []);

  useEffect(() => { applyLocale(); });
  useEffect(() => {
    const onHash = () => {
      const next = readRoute();
      // Leaving Create with unsaved caption edits: ask first, and stay if the answer is no.
      if (pageRef.current === 'create' && next !== 'create' && !confirmLeave(editsRef.current)) { location.hash = 'create'; return; }
      setPage(next);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  // Closing or reloading the tab with unsaved caption edits: the browser asks first.
  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent) => { if (hasUnsavedEdits(editsRef.current)) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);
  /** Lock because the person asked to: ask first when caption edits would be lost. */
  const askLock = () => { if (confirmLeave(editsRef.current)) lock(); };

  function lock() {
    uploadingRef.current?.controller.abort();
    for (const url of uploadedMedia.values()) URL.revokeObjectURL(url);
    uploadedMedia.clear();
    // Signing out removes the session cookie too, so a reload shows the login screen again.
    if (demoRef.current) disconnect(); else void signOut();
    settingsMemory.current = {};
    signedInRef.current = false; demoRef.current = false;
    setSignedIn(false); setDemo(false); setModal(null); setPending(null); setUploading(null);
    setState(emptyState()); setEdits({}); selectDraft(null); setErrorState(null); setToastState(null);
    window.scrollTo?.(0, 0);
  }
  useEffect(() => {
    const onLocked = () => lock();
    window.addEventListener('studio-locked', onLocked);
    return () => window.removeEventListener('studio-locked', onLocked);
  });

  const sync: () => Promise<void> = useCallback(async () => {
    if (!signedInRef.current || demoRef.current || polling.current) return;
    polling.current = true;
    try {
      const next = await readState();
      setState(next);
      setErrorState(prev => prev?.source === 'refresh' ? null : prev); // The studio answers again.
      const p = pendingRef.current;
      const op = p ? next.operations.find(x => x.id === p.id) : undefined;
      if (p && op?.status === 'running' && (p.phase !== 'running' || p.step !== op.step)) setPending({ ...p, phase: 'running', ...(op.step ? { step: op.step } : {}) });
      if (p && op && ['complete', 'failed'].includes(op.status)) {
        setPending(null);
        if (op.status === 'failed') fail(new Error(op.error ?? ''));
        else finished(p, next, typeof op.result === 'string' ? op.result : null);
      }
    } catch (error) { fail(error, () => void sync(), 'refresh'); }
    finally { polling.current = false; }
  }, [toast, fail]); // eslint-disable-line react-hooks/exhaustive-deps

  /** A command worked: show the draft it made and say so. The demo says it is only a demo. */
  function finished(p: Pending, next: State, result: string | null) {
    if (result && next.drafts.some(d => d.id === result)) {
      selectDraft(result);
      setEdits(prev => { const { [result]: _gone, ...rest } = prev; return rest; });
      if (p.openResult) location.hash = 'create';
    }
    const outcome = p.action === 'publish' ? publishOutcome(next.drafts.find(d => d.id === (result || p.draftId))) : null;
    const message = outcome ? outcome[0] : p.success;
    toast(demoRef.current ? t('{message} (demo only)', { message: t(sourceMessage(message)) }) : message, outcome?.[1]);
  }

  useEffect(() => {
    if (!signedIn || demo) return;
    // Look more often while a request is running, so its steps and its end show up quickly.
    const timer = setInterval(() => void sync(), working ? 2000 : 8000);
    return () => clearInterval(timer);
  }, [signedIn, demo, sync, working]);

  // `id` is only given when retrying: the studio ignores an id it already has, so a retry never runs twice.
  // At run time it resolves to true when the request went through, or to the error message when it failed (dialogs use this to stay open).
  const command = useCallback(async (payload: Record<string, unknown>, label: string, success: string, id: string = crypto.randomUUID()): Promise<void> => {
    if (pendingRef.current || uploadingRef.current) { toast(t('Let the current request finish first.')); return t('Let the current request finish first.') as unknown as void; }
    setErrorState(prev => prev?.source === 'action' ? null : prev); // A new try starts clean.
    setPending({ id, action: String(payload.action), label: sourceMessage(label), success: sourceMessage(success), started: Date.now(), phase: 'sending',
      openResult: payload.action === 'recover_missed', scope: scopeOf(payload), ...(typeof payload.draft_id === 'string' ? { draftId: payload.draft_id } : {}) });
    try {
      if (demoRef.current) {
        await new Promise(resolve => setTimeout(resolve, 450));
        const p = pendingRef.current as Pending | null;
        if (!signedInRef.current || !demoRef.current || p?.id !== id) return;
        const next = structuredClone(stateRef.current);
        const result = demoCommand(next, { ...payload, id, action: String(payload.action) }) ?? null;
        setState(next);
        setPending(null);
        finished(p, next, result);
        return true as unknown as void;
      }
      await dispatch({ ...payload, id });
      if (!signedInRef.current || (pendingRef.current as Pending | null)?.id !== id) return true as unknown as void;
      const now = pendingRef.current as Pending | null;
      if (now?.phase === 'sending') setPending({ ...now, phase: 'running' });
      await sync();
      return true as unknown as void;
    } catch (error) { setPending(null); fail(error, () => void command(payload, label, success, id)); return explainError(error).message as unknown as void; }
  }, [sync, toast, fail]);

  // On load: a browser that is still signed in (the session cookie) goes straight in.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        if (!await resume() || !active) return;
        const next = await readState();
        if (!active || signedInRef.current) return;
        setState(next);
        signedInRef.current = true;
        setSignedIn(true);
      } catch { if (active && !signedInRef.current) disconnect(); }
      finally { if (active) setChecking(false); }
    })();
    return () => { active = false; };
  }, []);

  async function login(password: string, remember = true) {
    await connect(password, remember);
    try { setState(await readState()); }
    catch (error) { disconnect(); throw error; }
    signedInRef.current = true;
    setSignedIn(true);
  }

  /** Look around with sample content. Nothing leaves the browser. */
  function startDemo() {
    disconnect();
    signedInRef.current = true; demoRef.current = true;
    setState(demoState()); setDemo(true); setSignedIn(true); selectDraft(null);
    setSeed(prev => ({ type: 'image', nonce: prev.nonce + 1 }));
    if (location.hash === '#overview') setPage('overview'); else location.hash = 'overview';
  }

  function changeLanguage(code: Language) { setLocale(code); applyLocale(); rerender(); }

  function watchVideo(draft: Draft) {
    const source = draft.source;
    const show = (url: string) => openModal({ title: t('Your uploaded video'), description: t('Review the original video attached to this post.'),
      body: <><video className="uploaded-player" src={url} controls playsInline preload="metadata"></video>
        <a className="text-link" href={url} download={source.name}>{t('Download video if playback is unavailable')}</a></> });
    if (source.upload_id) {
      const cached = uploadedMedia.get(source.upload_id);
      if (cached) { show(cached); return; }
      openModal({ title: t('Your uploaded video'), description: t('Loading your private video…'), body: <p role="status">{t('Downloading the saved video for playback.')}</p> });
      const request = new AbortController();
      mediaRequest.current = request;
      downloadUpload(source as Required<Pick<typeof source, 'upload_id' | 'name' | 'sha256' | 'size' | 'mime' | 'parts'>>, request.signal).then(blob => {
        if (mediaRequest.current !== request || !signedInRef.current) return;
        const url = URL.createObjectURL(blob);
        uploadedMedia.set(source.upload_id!, url); show(url);
      }, (error: Error) => {
        if (mediaRequest.current === request && signedInRef.current) openModal({ title: t('Video unavailable'), description: explainError(error).message, body: null });
      });
      return;
    }
    const id = source.id ?? '';
    if (/^[\w-]+$/.test(id) && sourceUrl(source.url))
      openModal({ title: t('Your selected video'), description: t('Playback uses your Google Drive access.'),
        body: <iframe className="drive-player" src={`https://drive.google.com/file/d/${id}/preview`} title={t('Selected video from Google Drive')} allow="fullscreen" referrerPolicy="no-referrer"></iframe> });
  }

  const studio: Studio = useMemo(() => ({
    state, pending, uploading, setUploading, blocked: Boolean(pending || uploading), command, toast, fail,
    selectedDraft, selectDraft,
    openDraft: id => { selectDraft(id); location.hash = 'create'; },
    newPost: type => { selectDraft(null); setSeed(prev => ({ type: type || 'image', nonce: prev.nonce + 1 })); location.hash = 'create'; },
    seed, edits,
    setEdit: (id, patch) => setEdits(prev => ({ ...prev, [id]: { ...prev[id], ...patch } })),
    clearEdit: id => setEdits(prev => { const { [id]: _gone, ...rest } = prev; return rest; }),
    openModal, closeModal, watchVideo, sync,
    demo, patchState: change => setState(change), lock: askLock,
    editNewsPrompts: () => { intent.current = { view: 'prompts', format: 'news', stage: 'news_selection' }; location.hash = 'settings'; },
    settingsMemory: settingsMemory.current,
    takeIntent: () => { const taken = intent.current; intent.current = null; return taken; },
  }), [state, demo, pending, uploading, setUploading, command, toast, fail, selectedDraft, seed, edits, openModal, closeModal, sync]); // eslint-disable-line react-hooks/exhaustive-deps

  const toastText = toastState ? t(sourceMessage(toastState.message)) : '';
  const dismissError = () => setErrorState(null);
  // Messages sit inside an open dialog, so the dialog's backdrop never covers them.
  const overlay = <ProgressOverlay pending={pending} uploading={uploading} demo={demo} done={toastState ? toastText : null} error={errorState} onDismiss={dismissError} />;
  return (
    <>
      {checking && !signedIn ? <div className="login-layout" aria-busy="true"></div> : signedIn ? (
        <StudioContext.Provider value={studio}>
          <Layout page={page} profile={studioProfile(state)} demo={demo} connectionFailed={errorState?.source === 'refresh'} onLanguage={changeLanguage} onLock={askLock}>
            {page === 'overview' && <Overview />}
            {page === 'create' && <Create />}
            {page === 'schedule' && <SchedulePage />}
            {page === 'activity' && <ActivityPage />}
            {page === 'settings' && <Settings />}
          </Layout>
          {modal && <Dialog modal={modal} onClose={closeModal}>{overlay}</Dialog>}
        </StudioContext.Provider>
      ) : <Login onSubmit={login} onDemo={startDemo} onLanguage={changeLanguage} />}
      {!(signedIn && modal) && overlay}
    </>
  );
}
