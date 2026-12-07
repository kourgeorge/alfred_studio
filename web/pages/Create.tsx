import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactElement } from 'react';
import type { Draft, Network, PostType } from '../../lib/state.ts';
import captionStyles from '../../config/caption_styles.json' with { type: 'json' };
import { fileDetails, uploadFile, uploadedMedia, type FileDetails, type UploadManifest } from '../lib/uploads.ts';
import { Icon } from '../components/icons.tsx';
import { number, sourceMessage, t } from '../i18n/i18n.ts';
import { postTypeLabel, postTypeList, resolvePostType, resolveSource, sourceList } from '../lib/postTypes.ts';
import { Badge, DraftThumb, EmptyState, FacebookLink, Heading, InstagramLink, InstagramResult, LiveStatus, MediaPreview, NetworkBadges, NetworkIcon, PostHistory, DiscardButton, ProcessingActions, ReadyCheck, RetryNetworkButtons, TypeIcon, networkNames } from '../components/Shared.tsx';
import { NetworkChoices } from '../components/NetworkChoices.tsx';
import { studioProfile } from '../components/Layout.tsx';
import { SourceSelect } from '../components/ScheduleForm.tsx';
import { useStudio, type UploadJob } from '../lib/studio.ts';
import { INSTAGRAM_CAPTION_LIMIT, editable, formatDate, inZone, newsUrl, postTargets, sourceUrl, typeName, zonedParts, zoneName } from '../lib/utils.ts';

type SourceMode = 'library' | 'upload' | 'news';
interface Selection { id: string; file: File; details: FileDetails; url: string; manifest: UploadManifest | null }
const styles = captionStyles as Record<string, { label: string; description: string }>;
const TOO_LONG = 'The caption is too long for Instagram. Keep it to 2,200 characters, or post to Facebook only.';
const MEDIA_TYPES = 'image/jpeg,image/png,image/webp,video/mp4,video/quicktime,.mov';
export { uploadedMedia };

function publishSuccess(targets: Network[]): string {
  return targets.includes('instagram') ? targets.includes('facebook') ? 'Facebook and Instagram accepted your post' : 'Instagram accepted your post' : 'Facebook accepted your post';
}

/** After a publish finishes: say what each network did. Returns [message, isError] or null. */
export function publishOutcome(draft: Draft | undefined): [string, boolean] | null {
  if (!draft?.instagram) return null;
  const ig = draft.instagram.status;
  if (!postTargets(draft).includes('facebook')) return ig === 'processing' ? ['Instagram is processing your video', false] : null;
  if (['failed', 'uncertain'].includes(ig ?? '')) return ['Facebook accepted your post, but Instagram did not. Open the post for details.', true];
  if (ig === 'skipped') return ['Facebook accepted your post. It was skipped on Instagram.', false];
  return ['Facebook and Instagram accepted your post', false];
}

function OneTimeForm({ onSchedule }: { onSchedule: (when: Date) => void }): ReactElement {
  const { timezone } = studioProfile(useStudio().state);
  const p = zonedParts(new Date(Date.now() + 3600000), timezone);
  const [error, setError] = useState('');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      const when = inZone(String(new FormData(event.currentTarget).get('date')), timezone);
      if (when <= new Date()) throw new Error(t('Choose a time in the future.'));
      onSchedule(when);
    } catch (failure) { setError(t(sourceMessage((failure as Error).message))); }
  }
  const { closeModal } = useStudio();
  return (
    <form id="one-time-form" onSubmit={submit}>
      <label htmlFor="post-date">{t('Date & time · {zone}', { zone: zoneName(timezone) })}</label>
      <input id="post-date" name="date" type="datetime-local" defaultValue={`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`} required />
      <div id="one-time-error" className="form-error" role="alert">{error}</div>
      <div className="modal-actions"><button className="btn secondary" type="button" onClick={closeModal}>{t('Cancel')}</button>
        <button className="btn primary" type="submit"><Icon name="calendar" /> {t('Schedule post')}</button></div>
    </form>
  );
}

export function Create(): ReactElement {
  const studio = useStudio();
  const profile = studioProfile(studio.state);
  const { demo, editNewsPrompts, state, uploading, setUploading, blocked, command, toast, fail, selectedDraft, selectDraft, edits, setEdit, clearEdit, openModal, closeModal, seed } = studio;
  // The draft is shown as it was when it was opened. A background update does not replace the caption or the
  // revision being reviewed; it is picked up when another draft is opened or a request finishes.
  const latest = state.drafts.find(d => d.id === selectedDraft);
  const frozen = useRef<Draft | undefined>(undefined);
  const wasPending = useRef(studio.pending);
  if (latest?.id !== frozen.current?.id || (wasPending.current && !studio.pending) || (frozen.current && !latest)) frozen.current = latest;
  wasPending.current = studio.pending;
  const draft = frozen.current;
  const [fbLink, setFbLink] = useState('');
  const [sourceMode, setSourceMode] = useState<SourceMode>(seed.type === 'news' ? 'news' : draft?.type === 'news' ? 'news' : 'library');
  const [selectedType, setSelectedType] = useState(seed.type || 'image');
  const [postTypeId, setPostTypeId] = useState<string | null>(null);
  const [newsTypeId, setNewsTypeId] = useState<string | null>(null);
  const [captionStyle, setCaptionStyle] = useState('default');
  const [sources, setSources] = useState<Record<string, string | null>>({});
  const [selection, setSelection] = useState<Selection | null>(null);
  const [description, setDescription] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [hint, setHint] = useState('');
  const [undo, setUndo] = useState<{ id: string; text: string } | null>(null);
  const cameraPhoto = useRef<HTMLInputElement>(null);
  const cameraVideo = useRef<HTMLInputElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  // The file picker always shows the selected file, also when it came from the camera or a drop.
  useEffect(() => {
    const input = uploadInput.current;
    if (!input || !selection || input.files?.[0] === selection.file) return;
    try { const transfer = new DataTransfer(); transfer.items.add(selection.file); input.files = transfer.files; } catch { /* the preview below still shows the file */ }
  }, [selection, sourceMode]);

  // A new post (from the buttons elsewhere) starts from its format.
  const firstSeed = useRef(seed.nonce);
  useEffect(() => {
    if (firstSeed.current === seed.nonce) return;
    firstSeed.current = seed.nonce;
    setSelectedType(seed.type || 'image'); setPostTypeId(null);
    setSourceMode(seed.type === 'news' ? 'news' : 'library');
  }, [seed]);
  // Opening a draft shows its format.
  useEffect(() => {
    if (!draft) return;
    setSelectedType(draft.type);
    setSourceMode(mode => draft.type === 'news' ? 'news' : mode === 'news' ? 'library' : mode);
  }, [draft?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // A draft that appears (for example after Generate) is brought into view, with the caption box focused.
  const shownDraft = useRef<string | undefined>(draft?.id);
  useEffect(() => {
    if (!draft || shownDraft.current === draft.id) return;
    shownDraft.current = draft.id;
    const box = document.getElementById('caption');
    if (!box) return;
    box.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    box.focus({ preventScroll: true });
  }, [draft?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const types = postTypeList(state);
  const mediaTypes = types.filter(type => ['image', 'video', 'question'].includes(type.format));
  const current: PostType | null = resolvePostType(types, selectedType, postTypeId) ?? (sourceMode === 'library' ? mediaTypes[0] ?? null : null);
  const format = sourceMode === 'library' ? current?.format ?? selectedType : selectedType;
  const newsTypes = types.filter(type => type.format === 'news');
  const newsType = resolvePostType(types, 'news', newsTypeId);
  const sourceFor = (type: PostType | null) => sources[type?.id ?? selectedType] ?? type?.source_id ?? null;

  // What the draft would send: unsaved edits first, then what is saved.
  const edit = draft ? edits[draft.id] : undefined;
  const text = draft ? edit?.text ?? draft.text : '';
  const targets: Network[] = draft ? draft.type === 'news' ? ['facebook'] : edit?.targets ?? postTargets(draft) : ['facebook'];
  const igText: string | null = draft ? (edit?.instagramText !== undefined ? edit.instagramText : draft.instagram_text) || null : null;
  const separate = Boolean(draft && draft.type !== 'news' && targets.length === 2 && igText !== null);
  const igFinal = igText ?? text;
  const canEdit = editable(draft);
  const unsavedEdits = Boolean(edit && (edit.text !== undefined || edit.targets || edit.instagramText !== undefined));
  const overLimit = targets.includes('instagram') && !separate && text.length > INSTAGRAM_CAPTION_LIMIT;

  function draftCommand(action: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const d = draft!;
    const send = ['save_draft', 'schedule_draft', 'publish'].includes(action);
    return { action, draft_id: d.id, revision: edit?.revision ?? d.revision, text,
      ...(send ? { targets } : {}),
      ...(send && (d.instagram_text || edit?.instagramText !== undefined) ? { instagram_text: separate ? igText : '' } : {}), ...extra };
  }
  const change = (patch: Parameters<typeof setEdit>[1]) => draft && setEdit(draft.id, patch);
  // A new caption for this draft. The caption it replaces is kept here so one click can bring it back.
  function regenerate() {
    if (!draft || !canEdit || draft.type === 'news') return;
    const payload = { action: 'regenerate_caption', draft_id: draft.id, revision: edit?.revision ?? draft.revision, hint: hint.trim() };
    setUndo({ id: draft.id, text });
    clearEdit(draft.id);
    void command(payload, t('Writing a new caption…'), t('New caption ready'));
  }

  function clearSelection(keepUrl = false) {
    setSelection(prev => { if (prev && !keepUrl && !uploadedMedia.has(prev.id)) URL.revokeObjectURL(prev.url); return null; });
  }
  function selectUpload(file: File | undefined) {
    if (blocked || !file) return;
    try {
      const details = fileDetails(file);
      clearSelection();
      setSelection({ id: crypto.randomUUID(), file, details, url: URL.createObjectURL(file), manifest: null });
      selectDraft(null); setSelectedType(details.type); setUploadError('');
    } catch (failure) { clearSelection(); setUploadError((failure as Error).message); }
  }

  async function generateUpload(event: FormEvent) {
    event.preventDefault();
    if (blocked) return;
    const text = description.trim();
    if (!selection || !text || text.length > 2000) { setUploadError(t('Choose an image or video and describe it in a few words.')); return; }
    const job: UploadJob = { controller: new AbortController(), progress: 0, kind: selection.details.type === 'video' ? 'video' : 'photo' };
    setUploading(job); setUploadError('');
    try {
      // The demo keeps the file in the browser and sends nothing.
      const manifest = selection.manifest ?? (demo ? { id: selection.id, ...selection.details, sha256: '' }
        : await uploadFile(selection.file, selection.id, progress => { job.progress = progress; setUploading({ ...job }); }, job.controller.signal));
      selection.manifest = manifest;
      if (job.controller.signal.aborted) return;
      uploadedMedia.set(selection.id, selection.url);
      setUploading(null);
      await command({ action: 'generate_upload', type: selection.details.type, upload_id: selection.id, description: text, caption_style: captionStyle,
        ...(demo ? { demo_upload: manifest } : {}) },
        t('Writing your caption…'), t('Your uploaded post is ready to review'));
    } catch (failure) {
      setUploading(null);
      // Shown in the overlay, so it is not lost if the owner has left this page.
      if ((failure as Error).name === 'AbortError') toast(t('Upload cancelled. You can try again.'));
      else fail(failure);
    }
  }

  async function replaceMedia(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (blocked || !file || !draft || !canEdit || draft.type === 'news') return;
    let details: FileDetails;
    try { details = fileDetails(file); } catch (failure) { toast((failure as Error).message, true); return; }
    const id = crypto.randomUUID(), url = URL.createObjectURL(file);
    // Taken now, so caption edits made before choosing the file are saved with it.
    const payload = draftCommand('replace_media', { type: details.type, upload_id: id, ...(demo ? { demo_upload: { id, ...details } } : {}) });
    const job: UploadJob = { controller: new AbortController(), progress: 0, replace: true, kind: details.type === 'video' ? 'video' : 'photo' };
    setUploading(job);
    try {
      if (!demo) await uploadFile(file, id, progress => { job.progress = progress; setUploading({ ...job }); }, job.controller.signal);
      uploadedMedia.set(id, url);
      setUploading(null);
      await command(payload, t('Replacing the photo or video…'), t('Photo or video replaced'));
    } catch (failure) {
      URL.revokeObjectURL(url);
      setUploading(null);
      if ((failure as Error).name === 'AbortError') toast(t('Upload cancelled. You can try again.'));
      else fail(failure);
    }
  }


  function askPublish() {
    if (!draft) return;
    const both = targets.length === 2, ig = targets.includes('instagram');
    const tooLong = ig && igFinal.length > INSTAGRAM_CAPTION_LIMIT;
    const description = demo ? (ig ? t('This is a demo. Nothing will be sent to Facebook or Instagram.') : t('This is a demo. No post will be sent to Facebook.'))
      : both ? t('This publishes the selected media and the caption shown in your preview to the Facebook page and Instagram account of {name}.', { name: profile.name })
      : ig ? t('This publishes the selected media and the caption shown in your preview to the Instagram account of {name}.', { name: profile.name })
        : t('This publishes the selected media and the caption shown in your preview to the Facebook page of {name}.', { name: profile.name });
    const label = demo ? t('Simulate publishing') : both ? t('Publish to Facebook and Instagram') : ig ? t('Publish to Instagram') : t('Publish to Facebook');
    const payload = draftCommand('publish');
    openModal({ title: t('Ready for your audience?'), description, body: (
      <>
        <div className="publish-summary"><TypeIcon type={draft.type} /><strong>{draft.source.name}</strong></div>
        <div className="publish-post"><DraftThumb draft={draft} />
          {targets.map(n => (
            <div className="publish-caption-box" data-network={n} key={n}>
              <span className="publish-caption-label">{networkNames[n]}</span>
              <p className="publish-caption" dir="auto">{(n === 'instagram' ? igFinal : text).split('\n').slice(0, 4).join('\n')}</p></div>))}
          <button type="button" className="text-link" data-action="see-full-preview"
            onClick={() => { closeModal(); document.getElementById('live-preview')?.scrollIntoView?.({ behavior: 'smooth' }); }}>{t('See full preview')}</button></div>
        <div className="network-badges publish-networks">{targets.map(n => <span className="network-badge" data-network={n} key={n}><NetworkIcon network={n} /> {networkNames[n]}</span>)}</div>
        {tooLong && <p className="form-error" role="alert">{t(TOO_LONG)}</p>}
        <div className="modal-actions"><button className="btn secondary" onClick={closeModal}>{t('Keep editing')}</button>
          <button className="btn primary" data-action="confirm-publish" disabled={tooLong}
            onClick={() => { closeModal(); void command(payload, t('Publishing your post…'), t(publishSuccess(targets))); }}><Icon name="send" /> {label}</button></div>
      </>) });
  }
  function askRevert() {
    if (!draft) return;
    if (!unsavedEdits) { clearEdit(draft.id); return; }
    openModal({ title: t('Throw away your changes to this caption?'), description: t('Your typed changes will be lost and the saved version comes back.'), body: (
      <div className="modal-actions"><button className="btn secondary" data-action="cancel-revert" onClick={closeModal}>{t('Cancel')}</button>
        <button className="btn danger-solid" data-action="confirm-revert" onClick={() => { closeModal(); clearEdit(draft.id); }}>{t('Throw away changes')}</button></div>) });
  }
  function askDelete() {
    if (!draft) return;
    openModal({ title: t('Let this idea go?'), description: t('This deletes the draft and cancels its scheduled publication.'), body: (
      <div className="modal-actions"><button className="btn secondary" onClick={closeModal}>{t('Keep draft')}</button>
        <button className="btn danger-solid" data-action="confirm-delete-draft" onClick={() => {
          closeModal(); const payload = draftCommand('delete_draft'); clearEdit(draft.id); selectDraft(null);
          void command(payload, t('Deleting your draft…'), t('Draft deleted'));
        }}>{t('Delete draft')}</button></div>) });
  }
  function askSchedule() {
    openModal({ title: t('Give this post its moment.'), description: t('Choose a time in {zone}. Your post will publish at the next schedule check after that time.', { zone: zoneName(profile.timezone) }),
      body: <OneTimeForm onSchedule={when => { closeModal(); void command(draftCommand('schedule_draft', { scheduled_at: when.toISOString() }), t('Scheduling your post…'), t('Post scheduled')); }} /> });
  }

  const dis = blocked;
  const modeButtons: [SourceMode, string][] = [['library', t('Existing resources')], ['upload', t('Upload image or video')], ['news', t('News post')]];
  const styleHint = t(styles[captionStyle]?.description ?? '');
  const stylePicker = (
    <div className="caption-style-picker"><label htmlFor="caption-style">{t('Caption style')}</label>
      <select id="caption-style" aria-describedby="caption-style-hint" disabled={dis} value={captionStyle}
        onChange={e => Object.hasOwn(styles, e.target.value) && setCaptionStyle(e.target.value)}>
        {Object.entries(styles).map(([value, style]) => <option key={value} value={value}>{t(style.label)}</option>)}</select>
      <p id="caption-style-hint" className="field-hint" role="status">{styleHint} {t(sourceMode === 'library' && selectedType === 'question' ? 'Styles the next introduction. The question and answers stay unchanged.' : 'Applies to the next caption you generate.')}</p></div>
  );
  const generate = (
    <button className="btn primary generate-btn" data-action="generate" disabled={dis} onClick={() => {
      const type = sourceMode === 'news' ? newsType : current;
      void command({ action: 'generate', type: sourceMode === 'news' ? 'news' : format, caption_style: captionStyle,
        ...(type ? { post_type_id: type.id } : {}),
        ...(sourceMode === 'library' ? { source_id: resolveSource(sourceList(state), format, sourceFor(type))?.id } : {}) },
      t(sourceMode === 'news' ? 'Searching news and preparing your post…' : 'Creating your draft…'), t('Your draft is ready to review'));
    }}><Icon name="spark" /> {sourceMode === 'news' ? t('Find news & prepare post') : t(({ image: 'Generate photo draft', video: 'Generate video draft', question: 'Generate question draft' } as Record<string, string>)[format] ?? 'Generate photo draft')}</button>
  );

  const sourcePanel = (
    <div className="panel source-panel"><div className="step-title"><span>01</span><h2>{t('Choose your source')}</h2></div>
      <div className="source-picker" role="group" aria-label={t('Post source')}>{modeButtons.map(([mode, label]) => (
        <button type="button" key={mode} data-action="source-mode" data-mode={mode} aria-pressed={sourceMode === mode} className={sourceMode === mode ? 'selected' : ''} disabled={dis}
          onClick={() => { setSourceMode(mode); if (mode === 'news') setSelectedType('news'); else if (selectedType === 'news') setSelectedType(mode === 'upload' && selection ? selection.details.type : 'image'); setUploadError(''); }}>{label}</button>))}</div>
      {sourceMode === 'news' && (
        <>
          <div className="news-intro"><span className="type-icon news"><Icon name="news" /></span><h3>{t('Find a story worth sharing')}</h3>
            <p>{t('Search recent news from Israel and around the world. Alfred picks an interesting story and prepares a caption with the original article or video preview.')}</p>
            <p className="news-topics"><span>{['Road safety & accidents', 'Rules & regulations', 'New cars & technology', 'Transport & mobility'].map(topic => t(topic)).join(' · ')}</span></p></div>
          {newsTypes.length > 1 && (
            <div className="news-post-type"><label htmlFor="news-post-type">{t('Post type')}</label>
              <select id="news-post-type" disabled={dis} value={newsType?.id ?? ''} onChange={e => setNewsTypeId(e.target.value || null)}>
                {newsTypes.map(item => <option key={item.id} value={item.id}>{postTypeLabel(item)}</option>)}</select></div>)}
          <button className="text-link" type="button" data-action="edit-news-prompts" disabled={dis} onClick={editNewsPrompts}><Icon name="edit" /> {t('Edit news prompts')}</button>
          {stylePicker}{generate}
          <p className="field-hint">{t('Searches the past week. Review the story, source date, and caption before publishing.')}</p>
        </>)}
      {sourceMode === 'library' && (
        <>
          <div className={`format-picker post-type-choice${mediaTypes.length === 1 ? ' single' : ''}`} role="group" aria-label={t('Post type')}>{mediaTypes.map(item => {
            const on = item.id === current?.id;
            return (
              <button className={`format-option ${on ? 'selected' : ''}`} key={item.id} data-action="type" data-type={item.format} data-id={item.id} aria-pressed={on} disabled={dis}
                onClick={() => { setSelectedType(item.format); setPostTypeId(item.id); selectDraft(null); }}>
                <Icon name={item.format} /><span dir="auto">{postTypeLabel(item)}</span>{on && <span className="selected-dot"></span>}</button>);
          })}</div>
          <p className="field-hint">{({ image: t('A photo from your Drive folder, with a fresh Hebrew caption.'), video: t('A video from your Drive folder, with a caption to match.'),
            question: t('A question and its image from Google Forms, with the original answers.') } as Record<string, string>)[format]}</p>
          <div className="post-source-picker"><label htmlFor="post-source">{t('Source')}</label>
            <SourceSelect id="post-source" format={format} chosen={sourceFor(current)} disabled={dis}
              onChange={value => setSources(prev => ({ ...prev, [current?.id ?? selectedType]: value || null }))} /></div>
          {stylePicker}{generate}
        </>)}
      {sourceMode === 'upload' && (
        <form id="upload-form" onSubmit={e => void generateUpload(e)}>
          <div className="upload-dropzone" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); selectUpload(e.dataTransfer.files[0]); }}>
            <label htmlFor="media-upload">{t('Choose an image or video')}</label>
            <input id="media-upload" ref={uploadInput} type="file" accept={MEDIA_TYPES} disabled={dis} onChange={e => selectUpload(e.target.files?.[0])} />
            <div className="camera-options"><p className="camera-divider">{t('Or use your camera')}</p>
              <div className="camera-actions">
                <button type="button" className="btn secondary" data-action="capture-photo" aria-controls="camera-photo" disabled={dis} onClick={() => { if (cameraPhoto.current) { cameraPhoto.current.value = ''; cameraPhoto.current.click(); } }}><Icon name="camera" />{t('Take photo')}</button>
                <button type="button" className="btn secondary" data-action="capture-video" aria-controls="camera-video" disabled={dis} onClick={() => { if (cameraVideo.current) { cameraVideo.current.value = ''; cameraVideo.current.click(); } }}><Icon name="video" />{t('Record video')}</button></div>
              <input id="camera-photo" ref={cameraPhoto} type="file" accept="image/*" capture="environment" aria-label={t('Take photo')} hidden disabled={dis} onChange={e => selectUpload(e.target.files?.[0])} />
              <input id="camera-video" ref={cameraVideo} type="file" accept="video/*" capture="environment" aria-label={t('Record video')} hidden disabled={dis} onChange={e => selectUpload(e.target.files?.[0])} /></div>
            <p className="field-hint">{t('Or drop a file here. JPG, PNG, WebP up to 10 MB; MP4 or MOV up to 50 MB.')}</p></div>
          {selection && (
            <div className="upload-selection">
              {selection.details.type === 'image' ? <img src={selection.url} alt={t('Selected upload preview')} />
                : <video src={selection.url} controls playsInline preload="metadata" aria-label={t('Selected upload preview')}></video>}
              <div><strong>{selection.file.name}</strong>
                <span>{selection.file.size < 1024 * 1024 ? `${Math.ceil(selection.file.size / 1024)} KB` : `${(selection.file.size / 1024 / 1024).toFixed(1)} MB`} · {typeName(selection.details.type)}</span>
                <button type="button" className="text-link" data-action="remove-upload" disabled={dis} onClick={() => { clearSelection(); setUploadError(''); }}>{t('Remove file')}</button></div></div>)}
          <label htmlFor="upload-description">{t('Describe your image or video')}</label>
          <textarea id="upload-description" dir="auto" maxLength={2000} rows={3} required disabled={dis} value={description} onChange={e => setDescription(e.target.value)}
            placeholder={t('For example: Practicing parallel parking with a beginner.')} />
          <p className="field-hint">{t('A few words are enough. Your description and saved writing instructions guide the caption.')}</p>
          {stylePicker}
          <div id="upload-error" className="form-error" role="alert">{uploadError}</div>
          <button className="btn primary generate-btn" type="submit" disabled={dis || !selection || !description.trim()}><Icon name="spark" /> {t('Generate caption')}</button>
        </form>)}
      <div className="micro-note">{t('Creates a preview. You decide when to publish.')}</div></div>
  );

  const count = (value: string) => targets.includes('instagram') && !separate
    ? t('{count} / {limit} characters', { count: number(value.length), limit: number(INSTAGRAM_CAPTION_LIMIT) }) : t('{count} characters', { count: number(value.length) });
  const unsaved = unsavedEdits;
  const readonly = !canEdit || blocked;

  const captionPanel = (
    <div className="panel caption-panel"><div className="step-title"><span>02</span><h2>{t('Make it yours')}</h2>{draft && <Badge status={draft.status} draft={draft} />}</div>
      {draft ? (
        <>
          <div className="source-label"><Icon name={draft.type} /><span>{draft.source.name}</span>
            {sourceUrl(draft.source.url) && <a href={sourceUrl(draft.source.url)} target="_blank" rel="noopener noreferrer" aria-label={t('Open original media')}><Icon name="external" /></a>}</div>
          {canEdit && draft.type !== 'news' && (
            <div className="replace-media">
              <input id="replace-media" ref={replaceInput} type="file" accept={MEDIA_TYPES} aria-label={t('Replace photo or video')} hidden disabled={dis} onChange={e => void replaceMedia(e)} />
              <button type="button" className="btn secondary" data-action="replace-media" aria-controls="replace-media" disabled={dis} onClick={() => { if (replaceInput.current) { replaceInput.current.value = ''; replaceInput.current.click(); } }}><Icon name="image" /> {t('Replace photo or video')}</button>
              <p className="field-hint">{t('JPG, PNG, WebP up to 10 MB; MP4 or MOV up to 50 MB. Your caption stays as it is.')}</p></div>)}
          <label htmlFor="caption">{t('Post caption')} <span>{t('Hebrew supported')}</span></label>
          <textarea id="caption" dir="auto" maxLength={12000} readOnly={readonly} value={text} onChange={e => change({ text: e.target.value, revision: edit?.revision ?? draft.revision })} />
          <div className="caption-meta"><span id="caption-count" className={overLimit ? 'over' : ''}>{count(text)}</span><span id="edit-state">{unsaved ? t('Unsaved changes') : t('Saved draft')}</span></div>
          {canEdit && draft.type !== 'news' && (
            <div className="regenerate-caption">
              <label htmlFor="regenerate-hint">{t('Hint for a new caption (optional)')}</label>
              <input id="regenerate-hint" type="text" dir="auto" maxLength={300} disabled={dis} value={hint} onChange={e => setHint(e.target.value)}
                placeholder={t('For example: shorter, or more formal')} />
              <div className="regenerate-actions">
                <button type="button" className="btn secondary" data-action="regenerate-caption" disabled={dis} onClick={regenerate}><Icon name="spark" /> {t('Regenerate caption')}</button>
                {undo?.id === draft.id && <button type="button" className="text-link" data-action="undo-regenerate" disabled={dis}
                  onClick={() => { change({ text: undo.text, revision: edit?.revision ?? draft.revision }); setUndo(null); }}>{t('Undo: restore the previous caption')}</button>}</div></div>)}
          {canEdit && <p id="instagram-limit"className="form-error" role="status">{overLimit ? t(TOO_LONG) : ''}</p>}
          {draft.type !== 'news' && targets.length === 2 && (igText === null
            ? canEdit && <button type="button" className="text-link" data-action="ig-separate" disabled={dis} onClick={() => change({ instagramText: text, revision: edit?.revision ?? draft.revision })}><NetworkIcon network="instagram" /> {t('Write a separate Instagram caption')}</button>
            : (
              <>
                <label htmlFor="instagram-text">{t('Instagram caption')}</label>
                <textarea id="instagram-text" dir="auto" maxLength={12000} readOnly={readonly} value={igText} onChange={e => change({ instagramText: e.target.value, revision: edit?.revision ?? draft.revision })} />
                <div className="caption-meta"><span id="instagram-text-count" className={igText.length > INSTAGRAM_CAPTION_LIMIT ? 'over' : ''}>{t('{count} / {limit} characters', { count: number(igText.length), limit: number(INSTAGRAM_CAPTION_LIMIT) })}</span>
                  {canEdit && <button type="button" className="text-link" data-action="ig-shared" disabled={dis} onClick={() => change({ instagramText: '', revision: edit?.revision ?? draft.revision })}>{t('Use the shared caption')}</button>}</div>
                <p id="instagram-limit-separate" className="form-error" role="status">{igText.length > INSTAGRAM_CAPTION_LIMIT ? t(TOO_LONG) : ''}</p>
              </>))}
          {canEdit && <NetworkChoices targets={targets} idPrefix="target" disabled={dis} news={draft.type === 'news'} onChange={value => change({ targets: value, revision: edit?.revision ?? draft.revision })} />}
          <NetworkBadges draft={draft} /><LiveStatus draft={draft} /><InstagramResult draft={draft} />
          {draft.caption_style && draft.caption_style !== 'default' && Object.hasOwn(styles, draft.caption_style) && <p className="field-hint draft-style">{t('Generated style: {style}', { style: t(styles[draft.caption_style]!.label) })}</p>}
          {draft.type === 'news' && (
            <div className="news-source"><strong>{t('News source')}</strong><a href={newsUrl(draft.source.url)} target="_blank" rel="noopener noreferrer">{draft.source.publisher} <Icon name="external" /></a>
              <span>{t(draft.source.region === 'israel' ? 'Israel' : 'World')} · {t('Source date: {date}', { date: formatDate(draft.source.source_date) })}</span>
              <p>{t('Shares the original article or video as a link. Facebook controls its final preview.')}</p></div>)}
          {draft.error && <div className="form-error">{t(sourceMessage(draft.error))}</div>}
          {draft.status === 'uncertain' && draft.error_detail && <p className="field-hint">{t('Details: {error}', { error: t(sourceMessage(draft.error_detail)) })}</p>}
          {draft.status === 'uncertain' && targets.includes('facebook') && (
            <div className="uncertain-actions">
              <p className="field-hint">{t('We could not tell if Facebook published this post. Check first, so it is not posted twice.')}</p>
              <div className="action-bar">
                <button className="btn primary" data-action="check-facebook" disabled={dis}
                  onClick={() => void command({ action: 'check_facebook', draft_id: draft.id }, t('Looking for the post on your Facebook page…'), t('Facebook check finished'))}><Icon name="refresh" /> {t('Check Facebook')}</button>
                <button className="btn secondary" data-action="mark-published" disabled={dis}
                  onClick={() => void command({ action: 'mark_published', draft_id: draft.id, ...(fbLink.trim() ? { url: fbLink.trim() } : {}) }, t('Saving…'), t('Marked as published'))}><Icon name="check" /> {t("It's on Facebook")}</button>
                <button className="btn secondary" data-action="retry-facebook" disabled={dis}
                  onClick={() => void command({ action: 'retry_facebook', draft_id: draft.id }, t('Saving…'), t('The post is ready to publish again'))}><Icon name="send" /> {t("It's not there: try again")}</button></div>
              <label htmlFor="facebook-link">{t('Link to the post on Facebook (optional)')}</label>
              <input id="facebook-link" type="url" dir="ltr" value={fbLink} disabled={dis} onChange={e => setFbLink(e.target.value)} placeholder="https://www.facebook.com/…" /></div>)}
          <ProcessingActions draft={draft} disabled={dis} />
          <RetryNetworkButtons draft={draft} disabled={dis} />
          <DiscardButton draft={draft} />
          <ReadyCheck draft={draft} disabled={dis} />
          <PostHistory draft={draft} />
          {draft.status === 'scheduled' && <div className="inline-note"><Icon name="calendar" /> {t('Scheduled for {date}', { date: formatDate(draft.scheduled_at) })}</div>}
          {canEdit && (
            <>
              <div className="step-title publish-step"><span>03</span><h2>{t('Publish')}</h2></div>
              <div className="action-bar">
                <button className="btn primary" data-action="publish" disabled={dis} onClick={askPublish}><Icon name="send" /> {t('Publish now')}</button>
                <button className="btn secondary" data-action="schedule-draft" disabled={dis} onClick={askSchedule}><Icon name="calendar" /> {draft.status === 'scheduled' ? t('Change time') : t('Schedule post')}</button>
                <button className="btn secondary" data-action="save-draft" disabled={dis} onClick={() => void command(draftCommand('save_draft'), t('Saving your draft…'), t('Draft saved'))}><Icon name="check" /> {t('Save draft')}</button>
                <button className="text-link" data-action="revert-edits" disabled={dis} onClick={askRevert}>{t('Revert edits')}</button>
                <button className="icon-btn danger" data-action="delete-draft" aria-label={t('Delete draft')} disabled={dis} onClick={askDelete}><Icon name="trash" /></button></div>
              {draft.status === 'scheduled' && <button className="text-link cancel-schedule" data-action="cancel-draft" disabled={dis} onClick={() => void command(draftCommand('cancel_draft'), t('Updating your draft…'), t('Post moved back to drafts'))}>{t('Move back to drafts')}</button>}
            </>)}
        </>) : <EmptyState icon="edit" title={t('A fresh draft starts here')} description={t('Generate a post or open a saved draft to edit the caption.')} />}
    </div>
  );

  const shown: Network[] = draft ? targets : ['facebook'];
  const igWords = [...igFinal];
  const igCut = igWords.length > 125;
  return (
    <>
      <Heading title={t('Good ideas, ready to share.')} description={t('Pick a format, make it yours, and see exactly what goes out.')} />
      <div className="composer-layout"><section className="composer-controls">{sourcePanel}{captionPanel}
      </section>
      <section className="preview-column" id="live-preview">
        <div className="preview-heading"><span className="eyebrow">{t('LIVE PREVIEW')}</span><span>{shown.map(n => <span key={n}><NetworkIcon network={n} /> {networkNames[n]} </span>)}</span></div>
        {shown.includes('facebook') && (
          <article className="facebook-card"><div className="facebook-header"><div className="avatar">{profile.picture ? <img src={profile.picture} alt="" referrerPolicy="no-referrer" /> : profile.initials}</div><div><strong>{profile.name}</strong><span>{t('Post preview')} · <Icon name="globe" /></span></div><span className="facebook-more">···</span></div>
            <div id="preview-caption" className="preview-caption" dir="auto">{draft ? text : t('Your next post starts with an idea.\nGenerate a draft to see it here.')}</div>
            <MediaPreview draft={draft} />
            <div className="facebook-reactions"><span>♡</span><span>{t('Like')}</span><span>{t('Comment')}</span><span>{t('Share')}</span></div></article>)}
        {draft && targets.includes('instagram') && (
          <article className="instagram-card" aria-label="Instagram"><div className="instagram-header"><div className="avatar">{profile.picture ? <img src={profile.picture} alt="" referrerPolicy="no-referrer" /> : profile.initials}</div><strong dir="auto">{profile.name}</strong><span className="facebook-more">···</span></div>
            <div className={`instagram-media${draft.type === 'video' ? ' reel' : ''}`}><MediaPreview draft={draft} /></div>
            <div className="instagram-actions"><span>♡</span><span><Icon name="message" /></span><span><Icon name="send" /></span></div>
            <div id="instagram-caption" className="instagram-caption" dir="auto"><strong>{profile.name}</strong> {igCut ? igWords.slice(0, 125).join('').trimEnd() : igWords.join('')}{igCut && <>… <span className="instagram-more">{t('more')}</span></>}</div>
            <p className="instagram-limit-hint">{t('Instagram captions can have up to 2,200 characters.')}</p></article>)}
        <p className="preview-note"><Icon name="info" /> {t('A close preview of your post. Facebook may display media and line breaks differently.')}</p>
        <div className="result-links">
          {draft && <FacebookLink draft={draft} className="btn secondary" />}
          {draft && <InstagramLink draft={draft} className="btn secondary" />}</div>
      </section></div>
    </>
  );
}
