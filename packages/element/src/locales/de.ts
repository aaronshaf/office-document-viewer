import type { OdvElementMessages } from '../messages.js';

export const MESSAGES: OdvElementMessages = {
  'region.document': 'Dokument',
  'region.toolbar': 'Dokument-Symbolleiste',
  'region.viewport': 'Dokumentinhalt',
  'region.structure': 'Dokumentstruktur',

  'status.label': 'Dokumentstatus',
  'status.loading': 'Dokument wird geöffnet…',
  'status.ready': 'Dokument bereit',
  'status.pageOf': 'Seite {{current}} von {{total}}',
  'status.localOnly': 'Nur lokal',
  'status.loaded_zero': '{{count}} Seiten geladen',
  'status.loaded_one': '{{count}} Seite geladen',
  'status.loaded_two': '{{count}} Seiten geladen',
  'status.loaded_few': '{{count}} Seiten geladen',
  'status.loaded_many': '{{count}} Seiten geladen',
  'status.loaded_other': '{{count}} Seiten geladen',

  'mode.pages': 'Seiten',
  'mode.reader': 'Lesemodus',
  'mode.structure': 'Struktur',

  'error.generic': 'Dieses Dokument konnte nicht geöffnet werden. Versuchen Sie eine andere Datei.',
  'error.unsupported': 'Dieser Dateityp wird nicht unterstützt.',
  'error.password':
    'Dieses Dokument ist passwortgeschützt. Geben Sie das Passwort ein, um es zu öffnen.',
  'error.render': 'Dieses Dokument konnte nicht dargestellt werden.',
  'error.corrupt': 'Die Datei ist möglicherweise beschädigt.',

  'readerNav.found': '{{noun}} {{index}} von {{total}}',
  'readerNav.none': 'Keine {{noun}} in diesem Dokument',
  'readerNav.noNext': 'Keine nächste {{noun}}',
  'readerNav.noPrev': 'Keine vorherige {{noun}}',
  'readerNav.noun.heading': 'Überschrift',
  'readerNav.noun.table': 'Tabelle',
  'readerNav.noun.footnote': 'Fußnote',
  'readerNav.noun.figure': 'Abbildung',
  'readerNav.noun.math': 'Gleichung',

  'export.label': 'Exportieren',
  'export.accessibleHtml': 'Barrierefreies HTML exportieren',
  'export.epub': 'EPUB 3 exportieren',
  'export.done': 'Export abgeschlossen',
  'export.failed': 'Export fehlgeschlagen',

  'structure.title': 'Dokumentstruktur',
  'structure.filter': 'Struktur filtern…',
  'structure.noMatches': 'Keine Struktur entspricht diesem Filter.',
  'structure.treeLabel': 'Barrierefreiheits-Strukturbaum',
  'structure.issues': 'Strukturprobleme erkannt',

  'a11y.skipToContent': 'Zum Dokumentinhalt springen',
  'a11y.footnoteOpen': 'Anmerkung {{n}} öffnen',
  'a11y.footnoteClose': 'Anmerkung schließen',

  'announce.pageChange': 'Jetzt auf Seite {{current}} von {{total}}',
  'announce.modeChange': 'Ansicht „{{mode}}“',

  'common.close': 'Schließen',
};
