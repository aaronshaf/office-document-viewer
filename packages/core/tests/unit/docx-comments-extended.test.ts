import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocument, type CommentEntry, type FlowDocumentIR } from '../../src/index.js';
import { exportDocumentToMarkdown } from '../../src/export/markdown.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

interface CommentXml {
  readonly id: string;
  readonly author?: string;
  readonly initials?: string;
  readonly date?: string;
  /** One entry per paragraph; each becomes a `w:p` with its own `w14:paraId`. */
  readonly paragraphs: readonly { readonly paraId: string; readonly text: string }[];
}

interface CommentExXml {
  readonly paraId: string;
  readonly paraIdParent?: string;
  readonly done?: '0' | '1' | 'true' | 'false';
}

interface DocxOptions {
  readonly comments: readonly CommentXml[];
  /** When omitted, `word/commentsExtended.xml` is not written at all. */
  readonly commentsEx?: readonly CommentExXml[];
}

function commentXml(c: CommentXml): string {
  const attrs = [
    `w:id="${c.id}"`,
    c.author !== undefined ? `w:author="${c.author}"` : '',
    c.initials !== undefined ? `w:initials="${c.initials}"` : '',
    c.date !== undefined ? `w:date="${c.date}"` : '',
  ]
    .filter((a) => a !== '')
    .join(' ');
  const paras = c.paragraphs
    .map((p) => `<w:p w14:paraId="${p.paraId}" w14:textId="77777777"><w:r><w:t>${p.text}</w:t></w:r></w:p>`)
    .join('');
  return `<w:comment ${attrs}>${paras}</w:comment>`;
}

function makeCommentsDocx(options: DocxOptions): Uint8Array {
  const documentXml = `${XML_HEADER}
<w:document xmlns:w="${W}" xmlns:r="${R}">
  <w:body><w:p><w:r><w:t>Body text</w:t></w:r></w:p><w:sectPr/></w:body>
</w:document>`;

  const commentsXml = `${XML_HEADER}
<w:comments xmlns:w="${W}" xmlns:w14="${W14}">${options.comments.map(commentXml).join('')}</w:comments>`;

  const commentsExXml =
    options.commentsEx === undefined
      ? undefined
      : `${XML_HEADER}
<w15:commentsEx xmlns:w15="${W15}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">${options.commentsEx
          .map(
            (ex) =>
              `<w15:commentEx w15:paraId="${ex.paraId}"${
                ex.paraIdParent !== undefined ? ` w15:paraIdParent="${ex.paraIdParent}"` : ''
              }${ex.done !== undefined ? ` w15:done="${ex.done}"` : ''}/>`,
          )
          .join('')}</w15:commentsEx>`;

  const overrides = [
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`,
    `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>`,
    commentsExXml !== undefined
      ? `<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml"/>`
      : '',
  ].join('');
  const contentTypes = `${XML_HEADER}
<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides}</Types>`;

  const rootRels = `${XML_HEADER}
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`;

  const docRels = `${XML_HEADER}
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/comments" Target="comments.xml"/>${
    commentsExXml !== undefined
      ? `<Relationship Id="rId2" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/>`
      : ''
  }</Relationships>`;

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(docRels),
    'word/comments.xml': strToU8(commentsXml),
  };
  if (commentsExXml !== undefined) files['word/commentsExtended.xml'] = strToU8(commentsExXml);
  return zipSync(files);
}

/** Parses a synthetic package and returns its comments keyed by id. */
function parseComments(options: DocxOptions): Readonly<Record<string, CommentEntry>> {
  const doc = parseDocument(makeCommentsDocx(options)) as FlowDocumentIR;
  return doc.comments ?? {};
}

describe('docx comments: initials, threading and resolution (commentsExtended.xml)', () => {
  it('reads initials, author, date and resolved state for a top-level comment', () => {
    const comments = parseComments({
      comments: [
        {
          id: '0',
          author: 'Alice Author',
          initials: 'AA',
          date: '2026-01-05T10:00:00Z',
          paragraphs: [{ paraId: '1A000001', text: 'Please rephrase this.' }],
        },
      ],
      commentsEx: [{ paraId: '1A000001', done: '1' }],
    });

    expect(comments['0']).toEqual({
      id: '0',
      author: 'Alice Author',
      initials: 'AA',
      date: '2026-01-05T10:00:00Z',
      text: 'Please rephrase this.',
      resolved: true,
    });
    expect(comments['0']?.parentId).toBeUndefined();
  });

  it('resolves a threaded reply via w15:paraIdParent to parentId "0"', () => {
    const comments = parseComments({
      comments: [
        { id: '0', author: 'Alice', initials: 'AA', paragraphs: [{ paraId: '1A000001', text: 'Root question?' }] },
        { id: '1', author: 'Bob', initials: 'BB', paragraphs: [{ paraId: '1A000002', text: 'Yes, see section 3.' }] },
      ],
      commentsEx: [
        { paraId: '1A000001', done: '0' },
        { paraId: '1A000002', paraIdParent: '1A000001', done: '0' },
      ],
    });

    expect(comments['1']?.parentId).toBe('0');
    expect(comments['1']?.text).toBe('Yes, see section 3.');
    expect(comments['1']?.resolved).toBeUndefined();
    expect(comments['0']?.parentId).toBeUndefined();
  });

  it('matches a multi-paragraph comment by the paraId of its last paragraph', () => {
    const comments = parseComments({
      comments: [
        {
          id: '2',
          author: 'Carol',
          initials: 'CC',
          paragraphs: [
            { paraId: '2A000001', text: 'First paragraph.' },
            { paraId: '2A000002', text: 'Second paragraph.' },
          ],
        },
        { id: '3', author: 'Dan', initials: 'DD', paragraphs: [{ paraId: '3A000001', text: 'Reply to the thread.' }] },
      ],
      // Word keys the thread on the last paragraph's paraId, not the first.
      commentsEx: [
        { paraId: '2A000002', done: '1' },
        { paraId: '3A000001', paraIdParent: '2A000002', done: '1' },
      ],
    });

    expect(comments['2']?.text).toBe('First paragraph.\nSecond paragraph.');
    expect(comments['2']?.resolved).toBe(true);
    expect(comments['3']?.parentId).toBe('2');
    expect(comments['3']?.resolved).toBe(true);
  });

  it('ignores unknown and self-referencing parents without throwing or creating cycles', () => {
    const comments = parseComments({
      comments: [
        { id: '4', author: 'Erin', initials: 'EE', paragraphs: [{ paraId: '4A000001', text: 'Orphan reply.' }] },
        { id: '5', author: 'Frank', initials: 'FF', paragraphs: [{ paraId: '5A000001', text: 'Self-parented.' }] },
        { id: '6', author: 'Gail', initials: 'GG', paragraphs: [{ paraId: '6A000001', text: 'Loop A.' }] },
        { id: '7', author: 'Hal', initials: 'HH', paragraphs: [{ paraId: '7A000001', text: 'Loop B.' }] },
      ],
      commentsEx: [
        { paraId: '4A000001', paraIdParent: 'DEADBEEF' },
        { paraId: '5A000001', paraIdParent: '5A000001' },
        { paraId: '6A000001', paraIdParent: '7A000001' },
        { paraId: '7A000001', paraIdParent: '6A000001' },
      ],
    });

    expect(Object.keys(comments).sort()).toEqual(['4', '5', '6', '7']);
    expect(comments['4']?.parentId).toBeUndefined();
    expect(comments['5']?.parentId).toBeUndefined();

    // Exactly one edge of the A↔B loop may survive; following parents must terminate at a root.
    const edges = [comments['6']?.parentId, comments['7']?.parentId].filter((p) => p !== undefined);
    expect(edges.length).toBeLessThanOrEqual(1);
    expect(comments['6']?.parentId).not.toBe('6');
    expect(comments['7']?.parentId).not.toBe('7');
  });

  it('parses comments without commentsExtended.xml as flat, unresolved entries', () => {
    const comments = parseComments({
      comments: [{ id: '0', author: 'Alice', initials: 'AA', paragraphs: [{ paraId: '1A000001', text: 'Plain.' }] }],
    });
    expect(comments['0']).toEqual({ id: '0', author: 'Alice', initials: 'AA', text: 'Plain.' });
  });
});

describe('markdown export: resolved threads', () => {
  it('renders [Resolved] and indents threaded replies when showMarkup is enabled', () => {
    const doc = parseDocument(
      makeCommentsDocx({
        comments: [
          { id: '0', author: 'Alice', initials: 'AA', date: '2026-01-05', paragraphs: [{ paraId: '1A000001', text: 'Root question?' }] },
          { id: '1', author: 'Bob', initials: 'BB', paragraphs: [{ paraId: '1A000002', text: 'Threaded answer.' }] },
          { id: '2', author: 'Carol', initials: 'CC', paragraphs: [{ paraId: '2A000001', text: 'Unrelated open note.' }] },
        ],
        commentsEx: [
          { paraId: '1A000001', done: '1' },
          { paraId: '1A000002', paraIdParent: '1A000001', done: '1' },
          { paraId: '2A000001', done: '0' },
        ],
      }),
    ) as FlowDocumentIR;

    const markdown = exportDocumentToMarkdown(doc, { showMarkup: true });
    const lines = markdown.split('\n');

    expect(lines).toContain('- **Alice** [Resolved] (2026-01-05): Root question?');
    expect(lines).toContain('  - Reply by **Bob** [Resolved]: Threaded answer.');
    expect(lines).toContain('- **Carol**: Unrelated open note.');

    // Every comment appears exactly once.
    for (const text of ['Root question?', 'Threaded answer.', 'Unrelated open note.']) {
      expect(markdown.split(text).length - 1).toBe(1);
    }
  });

  it('keeps orphaned replies (unknown parent) as top-level entries', () => {
    const doc = parseDocument(
      makeCommentsDocx({
        comments: [{ id: '0', author: 'Erin', initials: 'EE', paragraphs: [{ paraId: '4A000001', text: 'Orphan reply.' }] }],
        commentsEx: [{ paraId: '4A000001', paraIdParent: 'DEADBEEF' }],
      }),
    ) as FlowDocumentIR;

    const markdown = exportDocumentToMarkdown(doc, { showMarkup: true });
    expect(markdown).toContain('- **Erin**: Orphan reply.');
    expect(markdown).not.toContain('Reply by');
  });

  it('does not render comments when showMarkup is disabled', () => {
    const doc = parseDocument(
      makeCommentsDocx({
        comments: [{ id: '0', author: 'Alice', initials: 'AA', paragraphs: [{ paraId: '1A000001', text: 'Hidden.' }] }],
        commentsEx: [{ paraId: '1A000001', done: '1' }],
      }),
    ) as FlowDocumentIR;

    expect(exportDocumentToMarkdown(doc, {})).not.toContain('[Resolved]');
  });
});
