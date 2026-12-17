import type { OdvElementMessages } from '../messages.js';

export const MESSAGES: OdvElementMessages = {
  'region.document': '文档',
  'region.toolbar': '文档工具栏',
  'region.viewport': '文档内容',
  'region.structure': '文档结构',

  'status.label': '文档状态',
  'status.loading': '正在打开文档…',
  'status.ready': '文档已就绪',
  'status.pageOf': '第 {{current}} 页，共 {{total}} 页',
  'status.localOnly': '仅本地',
  'status.loaded_zero': '已加载 {{count}} 页',
  'status.loaded_one': '已加载 {{count}} 页',
  'status.loaded_two': '已加载 {{count}} 页',
  'status.loaded_few': '已加载 {{count}} 页',
  'status.loaded_many': '已加载 {{count}} 页',
  'status.loaded_other': '已加载 {{count}} 页',

  'mode.pages': '页面',
  'mode.reader': '阅读视图',
  'mode.structure': '结构',

  'error.generic': '无法打开此文档，请尝试其他文件。',
  'error.unsupported': '不支持此文件类型。',
  'error.password': '该文档受密码保护，请输入密码以打开。',
  'error.render': '无法渲染此文档。',
  'error.corrupt': '文件可能已损坏。',

  'readerNav.found': '{{noun}} {{index}}/{{total}}',
  'readerNav.none': '此文档中没有{{noun}}',
  'readerNav.noNext': '没有下一个{{noun}}',
  'readerNav.noPrev': '没有上一个{{noun}}',
  'readerNav.noun.heading': '标题',
  'readerNav.noun.table': '表格',
  'readerNav.noun.footnote': '脚注',
  'readerNav.noun.figure': '图',
  'readerNav.noun.math': '公式',

  'export.label': '导出',
  'export.accessibleHtml': '导出无障碍 HTML',
  'export.epub': '导出 EPUB 3',
  'export.done': '导出完成',
  'export.failed': '导出失败',

  'structure.title': '文档结构',
  'structure.filter': '筛选结构…',
  'structure.noMatches': '没有符合此筛选条件的结构。',
  'structure.treeLabel': '无障碍结构树',
  'structure.issues': '检测到结构问题',

  'a11y.skipToContent': '跳到文档内容',
  'a11y.footnoteOpen': '打开注释 {{n}}',
  'a11y.footnoteClose': '关闭注释',

  'announce.pageChange': '当前为第 {{current}} 页，共 {{total}} 页',
  'announce.modeChange': '切换到{{mode}}',

  'common.close': '关闭',
};
