import type { CSSProperties } from 'react';
import { useWorkbench } from '../workbench';
import { Icon } from './Icon';
import type { IconName } from './Icon';
import { formatName } from './RuleFields';
import { useI18n } from '../lib/i18n';

const presetIcons: Record<string, IconName> = { P1: 'globe', P2: 'store', P3: 'mail', P4: 'crop', P5: 'resize', P6: 'feather' };

/** Fit brackets closing on one image, the same figure as the app icon. They tighten while files are dragged over. */
function FitArt() {
  return <svg className="wb-fit-art" aria-hidden="true" width="132" height="96" viewBox="0 0 132 96" fill="none" strokeLinecap="round" strokeLinejoin="round">
    <g className="wb-fit-back"><rect x="30" y="20" width="72" height="56" rx="8" /><rect x="36" y="26" width="60" height="44" rx="7" /></g>
    <g className="wb-fit-card">
      <rect x="44" y="32" width="44" height="32" rx="6" /><circle cx="55" cy="42" r="3" /><path d="M48 60l11-10 8 7 6-5 11 8" />
    </g>
    <path className="wb-fit-corner" style={{ '--x': 1, '--y': 1 } as CSSProperties} d="M14 24v-8a6 6 0 0 1 6-6h10" />
    <path className="wb-fit-corner" style={{ '--x': -1, '--y': 1 } as CSSProperties} d="M102 10h10a6 6 0 0 1 6 6v8" />
    <path className="wb-fit-corner" style={{ '--x': -1, '--y': -1 } as CSSProperties} d="M118 72v8a6 6 0 0 1-6 6h-10" />
    <path className="wb-fit-corner" style={{ '--x': 1, '--y': -1 } as CSSProperties} d="M30 86H20a6 6 0 0 1-6-6v-8" />
  </svg>;
}

export function EmptyDropzone() {
  const { pick, presets, activePresetId, applyPreset, busy } = useWorkbench();
  const { t, localizePreset } = useI18n();
  return <div className="wb-empty">
    <div className="wb-droparea">
      <FitArt />
      <h2>{t('empty.title')}</h2>
      <p>{t('empty.body')}</p>
      <div className="wb-drop-actions">
        <button className="wb-tool wb-accent pb-btn pb-btn--accent pb-btn--large" disabled={busy} onClick={() => pick('files')}><Icon name="plus" size={14} />{t('common.addFiles')}</button>
        <button className="wb-tool wb-outline pb-btn pb-btn--large" disabled={busy} onClick={() => pick('folder')}><Icon name="folder" size={14} />{t('common.addFolder')}</button>
      </div>
      <div className="wb-trust">
        <span><Icon name="monitor" size={13} />{t('status.local')}</span><span><Icon name="shield" size={13} />{t('status.protectOn')}</span>
      </div>
    </div>
    {presets.length > 0 && <section className="wb-empty-presets" aria-label={t('empty.presetsRegion')}>
      <h3 className="pb-overline">{t('empty.startWithPreset')}</h3>
      <div>{presets.map(localizePreset).map(p => <button key={p.id} aria-pressed={p.id === activePresetId} disabled={busy}
        onClick={() => applyPreset(p.id)} title={p.description || p.name}>
        <Icon name={presetIcons[(p.builtinId ?? '').toUpperCase()] ?? 'sliders'} size={18} />
        <span className="wb-preset-text"><b>{p.name}</b>
          <span className="wb-preset-spec">{p.description}</span></span>
        <span className="wb-format-tag" style={{ '--tone': `var(--pb-color-format-${p.rules.format}, var(--pb-color-text-secondary))` } as CSSProperties}>
          <i />{formatName(p.rules.format, t)}</span></button>)}</div>
    </section>}
  </div>;
}
