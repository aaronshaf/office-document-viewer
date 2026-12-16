import { getPartText, hasPart, type Archive } from '../../archive/zip.js';
import { DocumentParseError } from '../../errors.js';
import type { FormControlState, InlineNode, RunStyle } from '../../ir/types.js';
import { childElements, getAttr, parseXml, type XmlElement } from '../../xml/parser.js';
import { ODF_NS } from './ns.js';
import {
  resolveFormDropdown,
  resolveFormTextValue,
  resolveOdfCheckboxState,
  type OdfCheckboxState,
} from '../ooxml/formControls.js';
import { dr, type InlineState, type OdfFormDef, type OdtCtx } from './odtTypes.js';

function manifestHasEncryption(root: XmlElement): boolean {
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const el = stack.pop() as XmlElement;
    if (el.localName === 'encryption-data' || el.localName === 'encrypted-key' || el.localName === 'PGPData') {
      return true;
    }
    for (const child of el.children) {
      if (child.type === 'element') stack.push(child);
    }
  }
  return false;
}

export function assertNotEncryptedOdt(archive: Archive): void {
  if (!hasPart(archive, 'META-INF/manifest.xml')) return;
  const root = parseXml(getPartText(archive, 'META-INF/manifest.xml'), 'META-INF/manifest.xml');
  if (manifestHasEncryption(root)) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', 'Encrypted OpenDocument files are not supported', {
      part: 'META-INF/manifest.xml',
    });
  }
}

function formAttr(el: XmlElement | undefined, name: string): string | undefined {
  return getAttr(el, ODF_NS.form, name);
}

function odfCheckboxState(raw: string | undefined): OdfCheckboxState | null {
  if (raw === undefined) return null;
  const norm = raw.trim().toLowerCase();
  if (norm === 'checked') return 'checked';
  if (norm === 'unchecked') return 'unchecked';
  if (norm === 'unknown') return 'unknown';
  return null;
}

function registerFormControl(map: Map<string, OdfFormDef>, el: XmlElement): void {
  const kind = el.localName;
  const id = formAttr(el, 'id') ?? getAttr(el, ODF_NS.xml, 'id');
  if (id === undefined || id === '') return;

  if (kind === 'checkbox') {
    const label = formAttr(el, 'label');
    const entry: OdfFormDef = {
      kind: 'checkbox',
      tristate: formAttr(el, 'is-tristate') === 'true',
      currentState: odfCheckboxState(formAttr(el, 'current-state')),
      defaultState: odfCheckboxState(formAttr(el, 'state')),
      ...(label !== undefined ? { label } : {}),
    };
    map.set(id, entry);
    return;
  }
  if (kind === 'radio') {
    const curr = formAttr(el, 'current-selected');
    const def = formAttr(el, 'selected');
    const checked = curr !== undefined ? curr === 'true' : def === 'true';
    const label = formAttr(el, 'label') ?? formAttr(el, 'value');
    map.set(id, {
      kind: 'radio',
      checked,
      ...(label !== undefined ? { label } : {}),
    });
    return;
  }
  if (kind === 'combobox') {
    const options: string[] = [];
    for (const item of childElements(el, ODF_NS.form, 'item')) {
      const label = formAttr(item, 'label') ?? '';
      if (label !== '') options.push(label);
    }
    const selectedText = formAttr(el, 'current-value') ?? formAttr(el, 'value');
    map.set(id, {
      kind: 'combobox',
      options,
      ...(selectedText !== undefined ? { selectedText } : {}),
    });
    return;
  }
  if (kind === 'listbox') {
    const options: string[] = [];
    let resultIdx: number | null | undefined;
    let defaultIdx: number | null | undefined;
    for (const opt of childElements(el, ODF_NS.form, 'option')) {
      const label = formAttr(opt, 'label') ?? '';
      if (label !== '') options.push(label);
      const idx = options.length - 1;
      if (formAttr(opt, 'current-selected') === 'true') resultIdx = idx;
      if (formAttr(opt, 'selected') === 'true') defaultIdx = idx;
    }
    map.set(id, { kind: 'listbox', options, resultIdx, defaultIdx });
    return;
  }
  if (kind === 'text') {
    const maxRaw = formAttr(el, 'max-length');
    const maxParsed = maxRaw === undefined ? undefined : Number.parseInt(maxRaw, 10);
    if (maxParsed !== undefined && Number.isInteger(maxParsed)) {
      map.set(id, {
        kind: 'text',
        currentValue: formAttr(el, 'current-value') ?? null,
        defaultValue: formAttr(el, 'value') ?? null,
        maxLength: maxParsed,
      });
    } else {
      map.set(id, {
        kind: 'text',
        currentValue: formAttr(el, 'current-value') ?? null,
        defaultValue: formAttr(el, 'value') ?? null,
      });
    }
  }
}

export function collectOfficeForms(root: XmlElement | undefined, map: Map<string, OdfFormDef>): void {
  if (root === undefined) return;
  const walk = (el: XmlElement): void => {
    if (el.ns === ODF_NS.office && el.localName === 'forms') {
      for (const form of childElements(el, ODF_NS.form, 'form')) {
        for (const child of form.children) {
          if (child.type !== 'element' || child.ns !== ODF_NS.form) continue;
          registerFormControl(map, child);
        }
      }
    }
    for (const child of el.children) {
      if (child.type === 'element') walk(child);
    }
  };
  walk(root);
}

function trailingPlainTextAfter(parent: XmlElement, fromIndex: number): string {
  for (let i = fromIndex + 1; i < parent.children.length; i++) {
    const node = parent.children[i];
    if (node === undefined || node.type !== 'text') break;
    const trimmed = node.text.replace(/^\s+/, '');
    if (trimmed !== '') return trimmed;
  }
  return '';
}

function inlineNodeFromFormDef(def: OdfFormDef, style: RunStyle, skipVisible: boolean): InlineNode {
  if (def.kind === 'checkbox') {
    const odfState = resolveOdfCheckboxState(def.tristate, def.currentState, def.defaultState);
    const formControl: FormControlState = {
      kind: 'checkbox',
      checked: odfState === 'checked',
      odfState,
    };
    const label = def.label ?? '';
    const fallbackText = skipVisible || label === '' ? '' : label;
    return { kind: 'field', fieldType: 'unknown', fallbackText, style, formControl };
  }
  if (def.kind === 'radio') {
    const formControl: FormControlState = {
      kind: 'checkbox',
      checked: def.checked,
      odfState: def.checked ? 'checked' : 'unchecked',
    };
    const label = def.label ?? '';
    const fallbackText = skipVisible || label === '' ? '' : label;
    return { kind: 'field', fieldType: 'unknown', fallbackText, style, formControl };
  }
  if (def.kind === 'listbox') {
    const selected = resolveFormDropdown(def.options, def.resultIdx, def.defaultIdx);
    const fallbackText = skipVisible ? '' : (selected ?? '');
    const formControl: FormControlState = {
      kind: 'dropdown',
      ...(selected !== null ? { selectedText: selected } : {}),
      ...(def.options.length > 0 ? { options: def.options } : {}),
    };
    return { kind: 'field', fieldType: 'unknown', fallbackText, style, formControl };
  }
  if (def.kind === 'combobox') {
    const selected = def.selectedText;
    const fallbackText = skipVisible ? '' : (selected ?? '');
    const formControl: FormControlState = {
      kind: 'dropdown',
      ...(selected !== undefined && selected !== '' ? { selectedText: selected } : {}),
      ...(def.options.length > 0 ? { options: def.options } : {}),
    };
    return { kind: 'field', fieldType: 'unknown', fallbackText, style, formControl };
  }
  const resolved = resolveFormTextValue(def.currentValue, def.defaultValue, def.maxLength);
  const formControl: FormControlState = {
    kind: 'text',
    ...(def.maxLength !== null && def.maxLength !== undefined ? { maxLength: def.maxLength } : {}),
  };
  const fallbackText = skipVisible ? '' : resolved;
  return { kind: 'field', fieldType: 'unknown', fallbackText, style, formControl };
}

export function parseDrawControl(
  el: XmlElement,
  parent: XmlElement,
  index: number,
  ctx: OdtCtx,
  style: RunStyle,
  out: InlineNode[],
  state: InlineState,
): void {
  const ref = dr(el, 'control');
  if (ref === undefined) return;
  const def = ctx.formControls.get(ref);
  if (def === undefined) return;
  const trailing = trailingPlainTextAfter(parent, index);
  let skipVisible = false;
  if ((def.kind === 'checkbox' || def.kind === 'radio') && def.label !== undefined && def.label !== '' && trailing.startsWith(def.label)) {
    skipVisible = true;
  } else if (def.kind === 'listbox') {
    const selected = resolveFormDropdown(def.options, def.resultIdx, def.defaultIdx);
    if (selected !== null && trailing.startsWith(selected)) skipVisible = true;
  } else if (def.kind === 'combobox') {
    if (def.selectedText !== undefined && def.selectedText !== '' && trailing.startsWith(def.selectedText)) skipVisible = true;
  } else if (def.kind === 'text') {
    const resolved = resolveFormTextValue(def.currentValue, def.defaultValue, def.maxLength);
    if (resolved !== '' && trailing.startsWith(resolved)) skipVisible = true;
  }
  out.push(inlineNodeFromFormDef(def, style, skipVisible));
  state.lastSpace = false;
}
