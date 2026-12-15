import { useTranslation } from 'react-i18next';
import styles from '../App.module.css';
import type { ThemePreference } from '../lib/theme';

const OPTIONS: readonly { readonly value: ThemePreference; readonly labelKey: 'theme.system' | 'theme.light' | 'theme.dark' }[] = [
  { value: 'system', labelKey: 'theme.system' },
  { value: 'light', labelKey: 'theme.light' },
  { value: 'dark', labelKey: 'theme.dark' },
];

export interface ThemeSegmentedProps {
  readonly themePreference: ThemePreference;
  readonly onChange: (preference: ThemePreference) => void;
}

/** System | Light | Dark segmented control shared by the Landing header and the Viewer Display popover. */
export function ThemeSegmented({ themePreference, onChange }: ThemeSegmentedProps) {
  const { t } = useTranslation();
  return (
    <div className={styles.segmentedControl} role="group" aria-label={t('theme.label')}>
      {OPTIONS.map((option) => (
        <button
          key={option.value}
          type="button"
          className={styles.button}
          data-testid={`theme-${option.value}`}
          aria-pressed={themePreference === option.value}
          onClick={() => onChange(option.value)}
        >
          {t(option.labelKey)}
        </button>
      ))}
    </div>
  );
}
