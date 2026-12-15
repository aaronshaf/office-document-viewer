/**
 * Optional content (ISO 32000 §8.11): `/OCProperties` default configuration, group visibility and `/OCMD`
 * membership policies. Undeclared groups (dangling references) are treated as visible and reported once.
 */
import { evalOcmdPolicy } from './specHelpers.js';
import { isRef, type PdfDict, type PdfObj } from './lexer.js';
import type { PdfReader } from './xref.js';
import type { PdfOcgEntry } from '../../ir/types.js';

export interface OcResult {
  /** Stable group id (`ocg<objNum>`), absent for inline / unresolvable groups. */
  readonly id?: string;
  readonly visible: boolean;
}

export class OcgState {
  readonly entries: PdfOcgEntry[] = [];
  private readonly declared = new Set<number>();
  private readonly off = new Set<number>();
  private readonly on = new Set<number>();
  private baseOn = true;
  private readonly reported = new Set<number>();

  constructor(private readonly reader: PdfReader, ocProperties: PdfDict | undefined) {
    if (ocProperties === undefined) return;
    const d = reader.dict(ocProperties.m.get('D'));
    const base = reader.name(d?.m.get('BaseState'));
    this.baseOn = base !== 'OFF';
    for (const r of reader.array(d?.m.get('ON')) ?? []) if (isRef(r)) this.on.add(r.n);
    for (const r of reader.array(d?.m.get('OFF')) ?? []) if (isRef(r)) this.off.add(r.n);
    for (const r of reader.array(ocProperties.m.get('OCGs')) ?? []) {
      if (!isRef(r)) continue;
      const g = reader.dict(r);
      if (g === undefined) {
        reader.diag.warn('PDF_OCG_DANGLING', 'pdf', 'Optional content group list references a missing object');
        continue;
      }
      this.declared.add(r.n);
      const nm = reader.str(g.m.get('Name'));
      this.entries.push({ id: groupId(r.n), name: nm !== undefined ? decodeName(nm) : groupId(r.n), visible: this.isOn(r.n) });
    }
  }

  isOn(num: number): boolean {
    if (this.off.has(num)) return false;
    if (this.on.has(num)) return true;
    return this.baseOn;
  }

  private groupResult(num: number): OcResult {
    if (!this.declared.has(num) && !this.reported.has(num)) {
      this.reported.add(num);
      this.reader.diag.warn('PDF_OCG_DANGLING', 'pdf', 'Content references an optional content group missing from /OCProperties');
    }
    return { id: groupId(num), visible: this.declared.has(num) ? this.isOn(num) : true };
  }

  /** Evaluates an `/OC` entry (an OCG or OCMD, direct or by reference). */
  evaluate(raw: PdfObj | undefined): OcResult {
    const r = this.reader;
    const dict = r.dict(raw);
    if (dict === undefined) return { visible: true };
    const type = r.name(dict.m.get('Type'));
    if (type !== 'OCMD') return isRef(raw ?? null) ? this.groupResult((raw as { n: number }).n) : { visible: true };
    const ocgs = dict.m.get('OCGs');
    const refs: PdfObj[] = [];
    const resolved = r.resolve(ocgs ?? null);
    if (Array.isArray(resolved)) refs.push(...resolved);
    else if (isRef(ocgs ?? null)) refs.push(ocgs as PdfObj);
    const results = refs.filter(isRef).map((x) => this.groupResult(x.n));
    if (results.length === 0) return { visible: true };
    const policy = r.name(dict.m.get('P')) ?? 'AnyOn';
    const visible = evalOcmdPolicy(policy, results.map((x) => x.visible));
    const first = results[0];
    return first?.id !== undefined ? { id: first.id, visible } : { visible };
  }
}

export const groupId = (num: number): string => `ocg${num}`;

function decodeName(b: Uint8Array): string {
  if (b[0] === 0xfe && b[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < b.length; i += 2) out += String.fromCharCode(((b[i] as number) << 8) | (b[i + 1] as number));
    return out;
  }
  return String.fromCharCode(...b);
}
