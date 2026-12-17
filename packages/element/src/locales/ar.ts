import type { OdvElementMessages } from '../messages.js';

/**
 * Arabic uses all six CLDR plural categories. `status.loaded_*` is selected via
 * `Intl.PluralRules('ar')`: zero, one, two, few (3–10), many (11–99), other.
 * Every category keeps `{{count}}` so placeholder parity holds across locales.
 */
export const MESSAGES: OdvElementMessages = {
  'region.document': 'المستند',
  'region.toolbar': 'شريط أدوات المستند',
  'region.viewport': 'محتوى المستند',
  'region.structure': 'بنية المستند',

  'status.label': 'حالة المستند',
  'status.loading': 'جارٍ فتح المستند…',
  'status.ready': 'المستند جاهز',
  'status.pageOf': 'الصفحة {{current}} من {{total}}',
  'status.localOnly': 'محلي فقط',
  'status.loaded_zero': '{{count}} صفحات محمّلة',
  'status.loaded_one': '{{count}} صفحة محمّلة',
  'status.loaded_two': '{{count}} صفحتين محمّلتين',
  'status.loaded_few': '{{count}} صفحات محمّلة',
  'status.loaded_many': '{{count}} صفحة محمّلة',
  'status.loaded_other': '{{count}} صفحة محمّلة',

  'mode.pages': 'الصفحات',
  'mode.reader': 'القارئ',
  'mode.structure': 'البنية',

  'error.generic': 'تعذّر فتح هذا المستند. جرّب ملفًا آخر.',
  'error.unsupported': 'نوع الملف هذا غير مدعوم.',
  'error.password': 'هذا المستند محمي بكلمة مرور. أدخل كلمة المرور لفتحه.',
  'error.render': 'تعذّر عرض هذا المستند.',
  'error.corrupt': 'قد يكون الملف تالفًا.',

  'readerNav.found': '{{noun}} {{index}} من {{total}}',
  'readerNav.none': 'لا عناصر من نوع {{noun}} في هذا المستند',
  'readerNav.noNext': 'لا يوجد عنصر تالٍ من نوع {{noun}}',
  'readerNav.noPrev': 'لا يوجد عنصر سابق من نوع {{noun}}',
  'readerNav.noun.heading': 'العنوان',
  'readerNav.noun.table': 'الجدول',
  'readerNav.noun.footnote': 'الحاشية',
  'readerNav.noun.figure': 'الشكل',
  'readerNav.noun.math': 'المعادلة',

  'export.label': 'تصدير',
  'export.accessibleHtml': 'تصدير HTML قابل للوصول',
  'export.epub': 'تصدير EPUB 3',
  'export.done': 'اكتمل التصدير',
  'export.failed': 'فشل التصدير',

  'structure.title': 'بنية المستند',
  'structure.filter': 'تصفية البنية…',
  'structure.noMatches': 'لا توجد عناصر بنية تطابق هذا المرشح.',
  'structure.treeLabel': 'شجرة بنية إمكانية الوصول',
  'structure.issues': 'تم رصد مشكلات في البنية',

  'a11y.skipToContent': 'انتقل إلى محتوى المستند',
  'a11y.footnoteOpen': 'فتح الحاشية {{n}}',
  'a11y.footnoteClose': 'إغلاق الحاشية',

  'announce.pageChange': 'الصفحة الحالية {{current}} من {{total}}',
  'announce.modeChange': 'عرض {{mode}}',

  'common.close': 'إغلاق',
};
