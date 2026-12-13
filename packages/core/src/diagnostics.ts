import type { Diagnostic, DiagnosticSeverity } from './ir/types.js';

export interface DiagnosticInput {
  readonly severity: DiagnosticSeverity;
  readonly code: string;
  readonly part: string;
  readonly message: string;
  readonly qname?: string;
  readonly samplePath?: string;
}

interface Entry {
  severity: DiagnosticSeverity;
  code: string;
  part: string;
  qname: string | undefined;
  message: string;
  count: number;
  samplePath: string | undefined;
}

/**
 * Aggregates diagnostics by (severity, code, part, qname) so that a document with
 * 10,000 unsupported elements yields ONE diagnostic with `count: 10000`, never log spam.
 */
export class DiagnosticCollector {
  private readonly entries = new Map<string, Entry>();

  add(input: DiagnosticInput): void {
    const key = `${input.severity}|${input.code}|${input.part}|${input.qname ?? ''}`;
    const existing = this.entries.get(key);
    if (existing) {
      existing.count += 1;
      return;
    }
    this.entries.set(key, {
      severity: input.severity,
      code: input.code,
      part: input.part,
      qname: input.qname,
      message: input.message,
      count: 1,
      samplePath: input.samplePath,
    });
  }

  info(code: string, part: string, message: string, qname?: string): void {
    this.add(qname === undefined ? { severity: 'info', code, part, message } : { severity: 'info', code, part, message, qname });
  }

  warn(code: string, part: string, message: string, qname?: string): void {
    this.add(qname === undefined ? { severity: 'warning', code, part, message } : { severity: 'warning', code, part, message, qname });
  }

  error(code: string, part: string, message: string, qname?: string): void {
    this.add(qname === undefined ? { severity: 'error', code, part, message } : { severity: 'error', code, part, message, qname });
  }

  toArray(): Diagnostic[] {
    const out: Diagnostic[] = [];
    for (const e of this.entries.values()) {
      out.push({
        severity: e.severity,
        code: e.code,
        part: e.part,
        message: e.message,
        count: e.count,
        ...(e.qname !== undefined ? { qname: e.qname } : {}),
        ...(e.samplePath !== undefined ? { samplePath: e.samplePath } : {}),
      });
    }
    return out;
  }
}
