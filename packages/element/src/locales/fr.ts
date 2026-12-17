import type { OdvElementMessages } from '../messages.js';

export const MESSAGES: OdvElementMessages = {
  'region.document': 'Document',
  'region.toolbar': 'Barre d’outils du document',
  'region.viewport': 'Contenu du document',
  'region.structure': 'Structure du document',

  'status.label': 'État du document',
  'status.loading': 'Ouverture du document…',
  'status.ready': 'Document prêt',
  'status.pageOf': 'Page {{current}} sur {{total}}',
  'status.localOnly': 'Local uniquement',
  'status.loaded_zero': '{{count}} pages chargées',
  'status.loaded_one': '{{count}} page chargée',
  'status.loaded_two': '{{count}} pages chargées',
  'status.loaded_few': '{{count}} pages chargées',
  'status.loaded_many': '{{count}} pages chargées',
  'status.loaded_other': '{{count}} pages chargées',

  'mode.pages': 'Pages',
  'mode.reader': 'Lecteur',
  'mode.structure': 'Structure',

  'error.generic': 'Ce document n’a pas pu être ouvert. Essayez un autre fichier.',
  'error.unsupported': 'Ce type de fichier n’est pas pris en charge.',
  'error.password':
    'Ce document est protégé par un mot de passe. Saisissez le mot de passe pour l’ouvrir.',
  'error.render': 'Ce document n’a pas pu être affiché.',
  'error.corrupt': 'Le fichier est peut-être corrompu.',

  'readerNav.found': '{{noun}} {{index}} sur {{total}}',
  'readerNav.none': 'Pas de {{noun}} dans ce document',
  'readerNav.noNext': 'Pas de {{noun}} après la position actuelle',
  'readerNav.noPrev': 'Pas de {{noun}} avant la position actuelle',
  'readerNav.noun.heading': 'Titre',
  'readerNav.noun.table': 'Tableau',
  'readerNav.noun.footnote': 'Note de bas de page',
  'readerNav.noun.figure': 'Figure',
  'readerNav.noun.math': 'Équation',

  'export.label': 'Exporter',
  'export.accessibleHtml': 'Exporter le HTML accessible',
  'export.epub': 'Exporter en EPUB 3',
  'export.done': 'Export terminé',
  'export.failed': 'Échec de l’export',

  'structure.title': 'Structure du document',
  'structure.filter': 'Filtrer la structure…',
  'structure.noMatches': 'Aucun élément de structure ne correspond à ce filtre.',
  'structure.treeLabel': 'Arbre de structure d’accessibilité',
  'structure.issues': 'Problèmes de structure détectés',

  'a11y.skipToContent': 'Aller au contenu du document',
  'a11y.footnoteOpen': 'Ouvrir la note {{n}}',
  'a11y.footnoteClose': 'Fermer la note',

  'announce.pageChange': 'Page {{current}} sur {{total}} affichée',
  'announce.modeChange': 'Affichage {{mode}}',

  'common.close': 'Fermer',
};
