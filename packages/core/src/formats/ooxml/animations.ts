/**
 * PresentationML `p:timing` and ODF SMIL animation trees → click-build metadata.
 * Pure helpers mirror `/conformance/animations-timing.json`.
 */

import type { SlideAnimationStep } from '../../ir/types.js';
import { childElements, getAttr, type XmlElement } from '../../xml/parser.js';

export const PML_ANIM_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const ANIM_NS = 'urn:oasis:names:tc:opendocument:xmlns:animation:1.0';
const SMIL_NS = 'urn:oasis:names:tc:opendocument:xmlns:smil-compatible:1.0';
const PRES_NS = 'urn:oasis:names:tc:opendocument:xmlns:presentation:1.0';

export type SlideBuildStep = SlideAnimationStep;

export interface AnimationTimeline {
  readonly steps: readonly SlideBuildStep[];
}

/** Lean `anim_autorev_doubles_cycle`: each auto-reverse pass doubles cycle time. */
export function animationTotalDurationMs(durMs: number, repeatCount: number, autoRev: boolean): number {
  const cycle = autoRev ? durMs * 2 : durMs;
  return cycle * repeatCount;
}

/** Static final-frame visibility (exit hides; entrance shows; else initial). */
export function staticFinalFrameVisible(
  initiallyVisible: boolean,
  hasEntrance: boolean,
  hasExit: boolean,
): boolean {
  if (hasExit) return false;
  if (hasEntrance) return true;
  return initiallyVisible;
}

/** Whether entrance animations hide shapes at t=0 during interactive playback. */
export function staticInitialFrameVisible(initiallyVisible: boolean, hasEntrance: boolean): boolean {
  return hasEntrance ? false : initiallyVisible;
}

/** Click-gated node types in OOXML and ODP SMIL. */
export function isClickTriggeredNodeType(nodeType: string): boolean {
  return nodeType === 'clickEffect' || nodeType === 'on-click';
}

function collectSpTgtIds(container: XmlElement, out: string[], prefix: string): void {
  const stack: XmlElement[] = [container];
  while (stack.length > 0) {
    const el = stack.pop() as XmlElement;
    if (el.ns === PML_ANIM_NS && el.localName === 'spTgt') {
      const spid = getAttr(el, null, 'spid');
      if (spid !== undefined && spid !== '') out.push(`${prefix}shape-${spid}`);
    }
    for (const child of el.children) {
      if (child.type === 'element') stack.push(child);
    }
  }
}

function isClickTimingNode(cTn: XmlElement): boolean {
  const nodeType = getAttr(cTn, null, 'nodeType');
  if (isClickTriggeredNodeType(nodeType ?? '')) return true;
  const stCond = childElements(cTn, PML_ANIM_NS, 'stCondLst')[0];
  if (stCond === undefined) return false;
  for (const cond of childElements(stCond, PML_ANIM_NS, 'cond')) {
    const evt = getAttr(cond, null, 'evt');
    if (evt === 'onClick') return true;
  }
  return false;
}

function triggerFromNodeType(nodeType: string | undefined): SlideBuildStep['trigger'] {
  if (nodeType === 'withEffect') return 'withPrevious';
  if (nodeType === 'afterEffect') return 'afterPrevious';
  return 'click';
}

/** Walks `p:timing` and groups click / with / after effect containers into build steps. */
export function parsePptxTiming(root: XmlElement, idPrefix = ''): readonly SlideBuildStep[] | undefined {
  const timing = childElements(root, PML_ANIM_NS, 'timing')[0];
  if (timing === undefined) return undefined;
  const steps: SlideBuildStep[] = [];
  const visit = (el: XmlElement): void => {
    if (el.ns === PML_ANIM_NS && el.localName === 'par') {
      const cTn = childElements(el, PML_ANIM_NS, 'cTn')[0];
      const nodeType = cTn === undefined ? undefined : getAttr(cTn, null, 'nodeType');
      if (cTn !== undefined && (isClickTimingNode(cTn) || nodeType === 'withEffect' || nodeType === 'afterEffect')) {
        const ids: string[] = [];
        collectSpTgtIds(el, ids, idPrefix);
        const effect = childElements(cTn, PML_ANIM_NS, 'animEffect')[0];
        const effectName = effect === undefined ? undefined : getAttr(effect, null, 'filter') ?? getAttr(effect, null, 'transition');
        if (ids.length > 0) {
          const step: SlideBuildStep = {
            elementIds: ids,
            trigger: triggerFromNodeType(nodeType) ?? 'click',
            ...(effectName !== undefined && effectName !== '' ? { effect: effectName } : {}),
          };
          steps.push(step);
        }
      }
    }
    for (const child of el.children) {
      if (child.type === 'element') visit(child);
    }
  };
  visit(timing);
  return steps.length > 0 ? steps : undefined;
}

function odpPresAttr(el: XmlElement, name: string): string | undefined {
  return getAttr(el, PRES_NS, name);
}

/** ODP `anim:par` with `presentation:node-type="on-click"` build steps. */
export function parseOdpAnimBuildSteps(page: XmlElement): readonly SlideBuildStep[] | undefined {
  const steps: SlideBuildStep[] = [];
  const stack: XmlElement[] = [page];
  while (stack.length > 0) {
    const el = stack.pop() as XmlElement;
    if (el.ns === ANIM_NS && el.localName === 'par') {
      const nodeType = odpPresAttr(el, 'node-type');
      if (nodeType === 'on-click' || nodeType === 'with-previous' || nodeType === 'after-previous') {
        const target = getAttr(el, SMIL_NS, 'targetElement');
        const trigger =
          nodeType === 'with-previous' ? 'withPrevious' : nodeType === 'after-previous' ? 'afterPrevious' : 'click';
        if (target !== undefined && target !== '') steps.push({ elementIds: [target], trigger });
      }
    }
    for (const child of el.children) {
      if (child.type === 'element') stack.push(child);
    }
  }
  return steps.length > 0 ? steps : undefined;
}

export function buildAnimationTimeline(steps: readonly SlideBuildStep[]): AnimationTimeline {
  return { steps };
}