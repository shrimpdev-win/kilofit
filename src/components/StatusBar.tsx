import { useWorkbench } from '../workbench';
import { Icon } from './Icon';
import { useI18n } from '../lib/i18n';

export function StatusBar() {
  const { items, checked, page, outputPath, destination } = useWorkbench();
  const { t, locale } = useI18n();
  const overwrite = destination.collision === 'overwrite';
  const warning = destination.replaceSource || overwrite;
  const warnings = page?.counts.warn ?? 0;
  return <footer className="wb-status" aria-label={t('status.region')}>
    <span>{t('status.items', {n: items.length.toLocaleString(locale)})}</span>
    <span>{t('status.checked', {n: checked.size.toLocaleString(locale)})}</span>
    <span className={warnings ? 'wb-warn-count' : undefined}>{t('status.warnCount', {n: warnings})}</span>
    <span className="wb-save-path" title={outputPath}><Icon name="folder" size={12} />{outputPath || t('status.noOutput')}</span>
    <span className={warning ? 'wb-safety warn' : 'wb-safety'}><Icon name={warning ? 'warn' : 'shield'} size={12} />
      {t(destination.replaceSource ? 'status.replaceSoon' : overwrite ? 'status.overwriteOn' : 'status.protectOn')}</span>
    <span className="wb-local"><i />{t('status.local')}</span>
  </footer>;
}
