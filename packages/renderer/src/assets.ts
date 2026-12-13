import type { AssetEntry } from '@office-document-viewer/core';

export interface UrlAdapter {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
}

const defaultUrlAdapter: UrlAdapter = {
  createObjectURL(blob: Blob): string {
    return URL.createObjectURL(blob);
  },
  revokeObjectURL(url: string): void {
    URL.revokeObjectURL(url);
  },
};

interface DocumentRecord {
  readonly urls: ReadonlyMap<string, string>;
  readonly objectUrls: readonly string[];
}

/**
 * Manages object URLs for document binary assets with deterministic lifecycle semantics.
 */
export class AssetRegistry {
  private readonly urlAdapter: UrlAdapter;
  private readonly documents = new Map<string, DocumentRecord>();
  private readonly activeUrls = new Set<string>();

  constructor(urlAdapter: UrlAdapter = defaultUrlAdapter) {
    this.urlAdapter = urlAdapter;
  }

  acquireDocument(
    docId: string,
    assets: Readonly<Record<string, AssetEntry>>,
  ): Map<string, string> {
    this.releaseDocument(docId);

    const urls = new Map<string, string>();
    const objectUrls: string[] = [];

    for (const [id, entry] of Object.entries(assets)) {
      const blob = new Blob([new Uint8Array(entry.bytes)], { type: entry.mimeType });
      const url = this.urlAdapter.createObjectURL(blob);
      objectUrls.push(url);
      this.activeUrls.add(url);
      urls.set(id, url);
    }

    this.documents.set(docId, { urls, objectUrls });
    return urls;
  }

  releaseDocument(docId: string): void {
    const record = this.documents.get(docId);
    if (record === undefined) {
      return;
    }

    for (const url of record.objectUrls) {
      if (this.activeUrls.has(url)) {
        this.urlAdapter.revokeObjectURL(url);
        this.activeUrls.delete(url);
      }
    }

    this.documents.delete(docId);
  }

  disposeAll(): void {
    for (const docId of [...this.documents.keys()]) {
      this.releaseDocument(docId);
    }
  }

  activeUrlCount(): number {
    return this.activeUrls.size;
  }

  getActiveUrls(): readonly string[] {
    return [...this.activeUrls];
  }
}