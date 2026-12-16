function copyWithExecCommand(text: string): boolean {
  const selection = window.getSelection();
  const savedRanges: Range[] = [];
  if (selection !== null) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      savedRanges.push(selection.getRangeAt(index).cloneRange());
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  let copied = false;
  try {
    textarea.select();
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    textarea.remove();
    if (selection !== null) {
      selection.removeAllRanges();
      for (const range of savedRanges) {
        selection.addRange(range);
      }
    }
  }
  return copied;
}

/** Copies plain text via the async Clipboard API, restoring selection on the legacy fallback path. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied or insecure context: fall through to the legacy path.
  }
  return copyWithExecCommand(text);
}

/** Triggers a browser download for a Blob and revokes the object URL after handoff. */
export function downloadBlobFile(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Triggers a browser download for text content with the specified MIME type. */
export function downloadTextFile(filename: string, text: string, type: string): void {
  downloadBlobFile(filename, new Blob([text], { type }));
}

/** Sanitizes a document title into a safe download filename stem. */
export function exportFileBasename(title: string | undefined): string {
  const raw =
    title === undefined || title.trim() === ''
      ? 'document'
      : title.trim().replace(/\.[a-z0-9]+$/i, '');
  const safe = raw.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '');
  return safe === '' ? 'document' : safe;
}

/** Unicode-aware filename stem used for exported reader annotations. */
export function annotationFileBase(title: string): string {
  const base = title
    .replace(/\.[^./\\]+$/, '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return base === '' ? 'document' : base;
}
