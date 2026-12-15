import { useTranslation } from 'react-i18next';
import styles from '../App.module.css';
import { SUPPORTED_LANGUAGES, changeLanguage, clearLanguageQueryParam, findSupportedLanguage } from '../i18n';

/**
 * Compact native language switcher. Options are labelled in their own language so a user can find
 * theirs even when the UI is in a language they cannot read yet.
 */
export function LanguageSelector() {
  const { t, i18n } = useTranslation();
  const current = findSupportedLanguage(i18n.resolvedLanguage ?? i18n.language)?.code ?? 'en';

  return (
    <select
      className={`${styles.button} ${styles.languageSelect}`}
      data-testid="language-selector"
      aria-label={t('language.select')}
      value={current}
      onChange={(event) => {
        clearLanguageQueryParam();
        void changeLanguage(event.currentTarget.value);
      }}
    >
      {SUPPORTED_LANGUAGES.map((language) => (
        <option key={language.code} value={language.code} lang={language.code}>
          {language.nativeLabel}
        </option>
      ))}
    </select>
  );
}
