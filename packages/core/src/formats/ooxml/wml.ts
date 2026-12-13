import { NS } from '../../xml/namespaces.js';
import { childElements, firstChild, getAttr, type XmlElement } from '../../xml/parser.js';

/** WordprocessingML attribute (`w:name`), tolerating unprefixed spellings. */
export function wAttr(el: XmlElement | undefined, name: string): string | undefined {
  return getAttr(el, NS.w, name) ?? getAttr(el, null, name);
}

export function wVal(el: XmlElement | undefined): string | undefined {
  return wAttr(el, 'val');
}

export function wChild(el: XmlElement | undefined, name: string): XmlElement | undefined {
  return firstChild(el, NS.w, name);
}

export function wChildren(el: XmlElement | undefined, name?: string): XmlElement[] {
  return el === undefined ? [] : childElements(el, NS.w, name);
}

export function isW(el: XmlElement, name: string): boolean {
  return el.ns === NS.w && el.localName === name;
}
