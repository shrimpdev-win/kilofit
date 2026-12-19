import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useWorkbench } from '../workbench';
import type { ColorPalette, ThemeMode } from '../lib/types';
import { LOCALES, useI18n, type MessageKey } from '../lib/i18n';
import { CaptionIcon, Icon, type IconName } from './Icon';

const paletteChoices: ReadonlyArray<[ColorPalette, MessageKey, string, string]> = [
  ['cobalt', 'title.paletteCobalt', '#1D4ED8', '#60A5FA'],
  ['terracotta', 'title.paletteTerracotta', '#B84A14', '#F59E56'],
  ['emerald', 'title.paletteEmerald', '#0F766E', '#2DD4BF'],
  ['violet', 'title.paletteViolet', '#6D28D9', '#A78BFA'],
  ['obsidian', 'title.paletteObsidian', '#7A5F00', '#F59E0B'],
];

const themeChoices: ReadonlyArray<[ThemeMode, IconName, MessageKey, MessageKey]> = [
  ['system', 'monitor', 'title.themeSystem', 'title.themeSystemTip'],
  ['light', 'sun', 'title.themeLight', 'title.themeLightTip'],
  ['dark', 'moon', 'title.themeDark', 'title.themeDarkTip'],
];

const logo = new URL('./window-icon.png', import.meta.url).href;

const rovingSteps: Record<string, (index: number, count: number) => number> = {
  ArrowLeft: (i, n) => (i - 1 + n) % n, ArrowUp: (i, n) => (i - 1 + n) % n,
  ArrowRight: (i, n) => (i + 1) % n, ArrowDown: (i, n) => (i + 1) % n,
  Home: () => 0, End: (_i, n) => n - 1,
};

/** Roving tabindex for a group of aria-pressed buttons: one Tab stop, arrows/Home/End move and choose. */
function onRovingKey<T>(event: KeyboardEvent<HTMLDivElement>, values: readonly T[], current: T, choose: (value: T) => void) {
  const step = rovingSteps[event.key];
  if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
  const focused = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const next = step(focused >= 0 ? focused : Math.max(0, values.indexOf(current)), values.length);
  buttons[next]?.focus();
  if (values[next] !== current) choose(values[next]);
}

/** Globe button with a Fluent-style menu of the four display languages. */
function LanguageMenu() {
  const { settings, setAppearance } = useWorkbench();
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const current = LOCALES.find(item => item.id === locale) ?? LOCALES[0];
  const items = () => Array.from(wrap.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);

  useEffect(() => {
    if (!open) return;
    (items().find(item => item.getAttribute('aria-checked') === 'true') ?? items()[0])?.focus();
    const outside = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', outside);
    return () => window.removeEventListener('pointerdown', outside);
  }, [open]);

  function close(focus = true) {
    setOpen(false);
    if (focus) trigger.current?.focus();
  }
  function onMenuKey(event: KeyboardEvent<HTMLDivElement>) {
    const list = items();
    const index = list.indexOf(document.activeElement as HTMLButtonElement);
    const move: Record<string, number> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: list.length - 1 };
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Tab') {
      close(false);
    } else if (event.key in move) {
      event.preventDefault();
      list[(move[event.key] + list.length) % list.length]?.focus();
    }
  }
  function onTriggerKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
    }
  }

  return <div className="wb-lang-wrap" ref={wrap}>
    <button type="button" ref={trigger} className="wb-lang" aria-haspopup="menu" aria-expanded={open}
      // The visible code (KO/EN/…) is part of the name so voice control and axe's label-in-name check agree.
      aria-label={t('title.language') + ' ' + current.short} title={t('title.languageTooltip')}
      onClick={() => setOpen(!open)} onKeyDown={onTriggerKey}>
      <Icon name="globe" size={13} /><span className="wb-lang-code">{current.short}</span><Icon name="down" size={11} />
    </button>
    {open && <div className="wb-lang-menu pb-menu" role="menu" aria-label={t('title.language')} onKeyDown={onMenuKey}>
      {LOCALES.map(item => {
        const checked = item.id === locale;
        return <button type="button" key={item.id} className="pb-menu-item" role="menuitemradio" aria-checked={checked} lang={item.id} tabIndex={-1}
          onClick={() => {
            close();
            if (item.id !== settings.locale) setAppearance({ locale: item.id });
          }}>
          <span className="wb-lang-badge" aria-hidden="true">{item.short}</span>
          <span className="wb-lang-label">{item.label}</span>
          <span className="wb-lang-check" aria-hidden="true">{checked && <Icon name="check" size={13} />}</span>
        </button>;
      })}
    </div>}
  </div>;
}

export function TitleBar() {
  const { settings, setAppearance, reportError } = useWorkbench();
  const { t } = useI18n();
  const native = '__TAURI_INTERNALS__' in window;
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!native) return;
    const appWindow = getCurrentWindow();
    let active = true;
    let request = 0;
    const report = (error: unknown) => { if (active) reportError(error); };
    const refresh = async () => {
      if (!active) return;
      const current = ++request;
      try {
        const value = await appWindow.isMaximized();
        if (active && current === request) setMaximized(value);
      } catch (error) { report(error); }
    };
    const listener = appWindow.onResized(refresh);
    void listener.then(refresh, report);
    return () => { active = false; void listener.then(unlisten => unlisten(), () => {}); };
  }, [native, reportError]);
  const maximizeLabel = t(maximized ? 'title.restore' : 'title.maximize');
  const [brand, ...rest] = t('app.title').split(' · ');

  return <header className="wb-title" data-tauri-drag-region>
    <img src={logo} alt="" width="20" height="20" draggable="false" className="wb-logo" data-tauri-drag-region />
    <h1 className="wb-window-title" data-tauri-drag-region>
      {brand}{rest.length > 0 && <span className="wb-window-subtitle" data-tauri-drag-region> · {rest.join(' · ')}</span>}
    </h1>
    <div className="wb-title-space" data-tauri-drag-region />
    <div className="wb-title-controls">
      <div className="wb-palettes" role="group" aria-label={t('title.paletteGroup')}
        onKeyDown={event => onRovingKey(event, paletteChoices.map(choice => choice[0]), settings.colorPalette, colorPalette => setAppearance({ colorPalette }))}>
        {paletteChoices.map(([id, key, light, dark]) => <button type="button" key={id} className="wb-palette"
          data-palette-option={id} aria-label={t(key)} title={t(key)} aria-pressed={settings.colorPalette === id}
          tabIndex={settings.colorPalette === id ? 0 : -1}
          style={{ '--swatch': light, '--swatch-dark': dark } as CSSProperties}
          onClick={() => setAppearance({ colorPalette: id })}><i /></button>)}
      </div>
      <div className="wb-theme-seg" role="group" aria-label={t('title.theme')}
        onKeyDown={event => onRovingKey(event, themeChoices.map(choice => choice[0]), settings.themeMode, themeMode => setAppearance({ themeMode }))}>
        {themeChoices.map(([mode, icon, label, tip]) => <button type="button" key={mode} data-theme-option={mode}
          aria-pressed={settings.themeMode === mode} aria-label={t(label)} title={t(tip)} tabIndex={settings.themeMode === mode ? 0 : -1}
          onClick={() => setAppearance({ themeMode: mode })}><Icon name={icon} size={14} /></button>)}
      </div>
      <LanguageMenu />
    </div>
    <span className="wb-caption-divider" aria-hidden="true" />
    <div className="wb-caption">
      <button type="button" disabled={!native} title={t('title.minimize')} aria-label={t('title.minimize')} onClick={() => void getCurrentWindow().minimize()}><CaptionIcon name="minimize" /></button>
      <button type="button" disabled={!native} title={maximizeLabel} aria-label={maximizeLabel} onClick={() => void getCurrentWindow().toggleMaximize()}><CaptionIcon name={maximized ? 'restore' : 'maximize'} /></button>
      <button type="button" disabled={!native} title={t('common.close')} aria-label={t('title.closeWindow')} onClick={() => void getCurrentWindow().close()}><CaptionIcon name="close" /></button>
    </div>
  </header>;
}
