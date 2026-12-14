import type { PresentationIR, SlideNode } from '@office-document-viewer/core';

/** Where playback currently is: a slide (0-based index into `doc.slides`) and how many build steps are revealed. */
export interface PlaybackPosition {
  readonly slideIndex: number;
  readonly step: number;
}

type ShowDoc = Pick<PresentationIR, 'slides' | 'customShows'>;

/**
 * Ordered slide indices for the chosen custom show, or every slide when `showName` is null or unknown.
 * References outside the deck are dropped, and an empty show falls back to all slides.
 */
export function slideSequence(doc: ShowDoc, showName: string | null): readonly number[] {
  const all = doc.slides.map((_, index) => index);
  if (showName === null) {
    return all;
  }
  const show = doc.customShows?.find((candidate) => candidate.name === showName);
  if (show === undefined) {
    return all;
  }
  const filtered = show.slideIndices.filter(
    (index) => Number.isInteger(index) && index >= 0 && index < doc.slides.length,
  );
  return filtered.length > 0 ? filtered : all;
}

/**
 * Groups animation steps into click steps. A `withPrevious` / `afterPrevious` step joins the preceding click
 * step; everything else (including an unspecified trigger) starts a new one.
 */
export function buildStepGroups(slide: Pick<SlideNode, 'animationSteps'> | undefined): readonly (readonly string[])[] {
  const groups: string[][] = [];
  for (const step of slide?.animationSteps ?? []) {
    const joinsPrevious =
      (step.trigger === 'withPrevious' || step.trigger === 'afterPrevious') && groups.length > 0;
    if (joinsPrevious) {
      groups[groups.length - 1]?.push(...step.elementIds);
    } else {
      groups.push([...step.elementIds]);
    }
  }
  return groups.filter((group) => group.length > 0);
}

/** Element ids not yet revealed after `step` click steps. */
export function hiddenBuildElementIds(
  groups: readonly (readonly string[])[],
  step: number,
): ReadonlySet<string> {
  const hidden = new Set<string>();
  groups.slice(Math.max(0, step)).forEach((group) => group.forEach((id) => hidden.add(id)));
  return hidden;
}

export interface PlaybackContext {
  readonly sequence: readonly number[];
  readonly slides: readonly Pick<SlideNode, 'animationSteps'>[];
  readonly loop: boolean;
  /** When false (not presenting), slides move whole and builds are ignored. */
  readonly stepsEnabled: boolean;
}

function groupCount(ctx: PlaybackContext, slideIndex: number): number {
  return ctx.stepsEnabled ? buildStepGroups(ctx.slides[slideIndex]).length : 0;
}

function sequencePosition(ctx: PlaybackContext, slideIndex: number): number {
  const pos = ctx.sequence.indexOf(slideIndex);
  return pos < 0 ? 0 : pos;
}

/** Next click / ArrowRight / Space: reveal the next build step, else move to the next slide. */
export function advancePlayback(ctx: PlaybackContext, current: PlaybackPosition): PlaybackPosition {
  if (ctx.sequence.length === 0) {
    return current;
  }
  if (current.step < groupCount(ctx, current.slideIndex)) {
    return { slideIndex: current.slideIndex, step: current.step + 1 };
  }
  const pos = sequencePosition(ctx, current.slideIndex);
  let nextPos = pos + 1;
  if (nextPos >= ctx.sequence.length) {
    if (!ctx.loop || ctx.sequence.length < 2) {
      return current;
    }
    nextPos = 0;
  }
  return { slideIndex: ctx.sequence[nextPos] as number, step: 0 };
}

/** Previous / ArrowLeft: hide the last revealed step, else return to the previous slide fully built. */
export function retreatPlayback(ctx: PlaybackContext, current: PlaybackPosition): PlaybackPosition {
  if (ctx.sequence.length === 0) {
    return current;
  }
  if (current.step > 0) {
    return { slideIndex: current.slideIndex, step: current.step - 1 };
  }
  const pos = sequencePosition(ctx, current.slideIndex);
  let prevPos = pos - 1;
  if (prevPos < 0) {
    if (!ctx.loop || ctx.sequence.length < 2) {
      return current;
    }
    prevPos = ctx.sequence.length - 1;
  }
  const slideIndex = ctx.sequence[prevPos] as number;
  return { slideIndex, step: groupCount(ctx, slideIndex) };
}
