import styles from '../App.module.css';
import type { ThemePreference } from '../lib/theme';

const OPTIONS: readonly { readonly value: ThemePreference; readonly label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export interface ThemeSegmentedProps {
  readonly themePreference: ThemePreference;
  readonly onChange: (preference: ThemePreference) => void;
}

/** System | Light | Dark segmented control shared by the Landing header and the Viewer Display popover. */
export function ThemeSegmented({ themePreference, onChange }: ThemeSegmentedProps) {
  return (
    <div className={styles.segmentedControl} role="group" aria-label="Theme">
      {OPTIONS.map((option) => (
        <button
          key={option.value}
          type="button"
          className={styles.button}
          data-testid={`theme-${option.value}`}
          aria-pressed={themePreference === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
