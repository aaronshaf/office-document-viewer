import type { OdvElementMessages } from '../messages.js';

export const MESSAGES: OdvElementMessages = {
  'region.document': 'Documento',
  'region.toolbar': 'Barra de herramientas del documento',
  'region.viewport': 'Contenido del documento',
  'region.structure': 'Estructura del documento',

  'status.label': 'Estado del documento',
  'status.loading': 'Abriendo documento…',
  'status.ready': 'Documento listo',
  'status.pageOf': 'Página {{current}} de {{total}}',
  'status.localOnly': 'Solo local',
  'status.loaded_zero': '{{count}} páginas cargadas',
  'status.loaded_one': '{{count}} página cargada',
  'status.loaded_two': '{{count}} páginas cargadas',
  'status.loaded_few': '{{count}} páginas cargadas',
  'status.loaded_many': '{{count}} páginas cargadas',
  'status.loaded_other': '{{count}} páginas cargadas',

  'mode.pages': 'Páginas',
  'mode.reader': 'Lector',
  'mode.structure': 'Estructura',

  'error.generic': 'No se pudo abrir este documento. Prueba con otro archivo.',
  'error.unsupported': 'Este tipo de archivo no es compatible.',
  'error.password':
    'Este documento está protegido con contraseña. Introduce la contraseña para abrirlo.',
  'error.render': 'No se pudo mostrar este documento.',
  'error.corrupt': 'Es posible que el archivo esté dañado.',

  'readerNav.found': '{{noun}} {{index}} de {{total}}',
  'readerNav.none': 'No hay {{noun}} en este documento',
  'readerNav.noNext': 'No hay {{noun}} siguiente',
  'readerNav.noPrev': 'No hay {{noun}} anterior',
  'readerNav.noun.heading': 'Encabezado',
  'readerNav.noun.table': 'Tabla',
  'readerNav.noun.footnote': 'Nota al pie',
  'readerNav.noun.figure': 'Figura',
  'readerNav.noun.math': 'Ecuación',

  'export.label': 'Exportar',
  'export.accessibleHtml': 'Exportar HTML accesible',
  'export.epub': 'Exportar EPUB 3',
  'export.done': 'Exportación completada',
  'export.failed': 'Error al exportar',

  'structure.title': 'Estructura del documento',
  'structure.filter': 'Filtrar estructura…',
  'structure.noMatches': 'Ninguna estructura coincide con este filtro.',
  'structure.treeLabel': 'Árbol de estructura de accesibilidad',
  'structure.issues': 'Se detectaron problemas de estructura',

  'a11y.skipToContent': 'Saltar al contenido del documento',
  'a11y.footnoteOpen': 'Abrir nota {{n}}',
  'a11y.footnoteClose': 'Cerrar nota',

  'announce.pageChange': 'Ahora en la página {{current}} de {{total}}',
  'announce.modeChange': 'Vista {{mode}}',

  'common.close': 'Cerrar',
};
