import type { ReactElement } from 'react';
import type { Draft } from '../../lib/state.ts';
import { Icon } from './icons.tsx';
import { t } from '../i18n/i18n.ts';
import { Badge, DraftThumb, TargetIcons, captionStart } from './Shared.tsx';
import { useStudio } from '../lib/studio.ts';
import { formatDate, postTargets, typeName } from '../lib/utils.ts';

/** One saved draft in a list; opens it in the editor. */
export function DraftRow({ draft }: { draft: Draft }): ReactElement {
  const { openDraft } = useStudio();
  return (
    <button className="draft-row" data-action="open-draft" data-id={draft.id} onClick={() => openDraft(draft.id)}>
      <DraftThumb draft={draft} />
      <div className="draft-row-main"><strong dir="auto" className="draft-caption">{captionStart(draft) || draft.source.name}</strong>
        <span>{typeName(draft.type)} <b>·</b> {formatDate(draft.created_at)}</span>
        <small className="draft-file" dir="auto">{draft.source.name}</small></div>
      <TargetIcons targets={postTargets(draft)} /><Badge status={draft.status} draft={draft} />
      <span className="draft-open">{t('Review')} <Icon name="arrow" /></span>
    </button>
  );
}
