import type { OdvElementMessages } from '../messages.js';

export const MESSAGES: OdvElementMessages = {
  'region.document': 'ドキュメント',
  'region.toolbar': 'ドキュメントのツールバー',
  'region.viewport': 'ドキュメントの内容',
  'region.structure': '文書構造',

  'status.label': 'ドキュメントの状態',
  'status.loading': 'ドキュメントを開いています…',
  'status.ready': 'ドキュメントの準備ができました',
  'status.pageOf': '{{current}} / {{total}} ページ',
  'status.localOnly': 'ローカルのみ',
  'status.loaded_zero': '{{count}} ページ読み込み済み',
  'status.loaded_one': '{{count}} ページ読み込み済み',
  'status.loaded_two': '{{count}} ページ読み込み済み',
  'status.loaded_few': '{{count}} ページ読み込み済み',
  'status.loaded_many': '{{count}} ページ読み込み済み',
  'status.loaded_other': '{{count}} ページ読み込み済み',

  'mode.pages': 'ページ',
  'mode.reader': 'リーダー',
  'mode.structure': '構造',

  'error.generic': 'このドキュメントを開けませんでした。別のファイルをお試しください。',
  'error.unsupported': 'このファイル形式には対応していません。',
  'error.password':
    'このドキュメントはパスワードで保護されています。開くにはパスワードを入力してください。',
  'error.render': 'このドキュメントを表示できませんでした。',
  'error.corrupt': 'ファイルが破損している可能性があります。',

  'readerNav.found': '{{noun}} {{index}} / {{total}}',
  'readerNav.none': 'このドキュメントに{{noun}}はありません',
  'readerNav.noNext': '次の{{noun}}はありません',
  'readerNav.noPrev': '前の{{noun}}はありません',
  'readerNav.noun.heading': '見出し',
  'readerNav.noun.table': '表',
  'readerNav.noun.footnote': '脚注',
  'readerNav.noun.figure': '図',
  'readerNav.noun.math': '数式',

  'export.label': 'エクスポート',
  'export.accessibleHtml': 'アクセシブルな HTML をエクスポート',
  'export.epub': 'EPUB 3 をエクスポート',
  'export.done': 'エクスポートが完了しました',
  'export.failed': 'エクスポートに失敗しました',

  'structure.title': '文書構造',
  'structure.filter': '構造を絞り込む…',
  'structure.noMatches': 'このフィルターに一致する構造はありません。',
  'structure.treeLabel': 'アクセシビリティ構造ツリー',
  'structure.issues': '構造の問題を検出しました',

  'a11y.skipToContent': 'ドキュメントの内容へスキップ',
  'a11y.footnoteOpen': '注 {{n}} を開く',
  'a11y.footnoteClose': '注を閉じる',

  'announce.pageChange': '{{current}} / {{total}} ページを表示中',
  'announce.modeChange': '{{mode}}表示',

  'common.close': '閉じる',
};
