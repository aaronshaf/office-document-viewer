import type { SlideNode } from '@office-document-viewer/core';
import { describe, expect, it } from 'vitest';
import {
  advancePlayback,
  buildStepGroups,
  hiddenBuildElementIds,
  retreatPlayback,
  slideSequence,
  type PlaybackContext,
} from '../playback';

const slide = (
  steps?: { ids: string[]; trigger?: 'click' | 'withPrevious' | 'afterPrevious' }[],
): Pick<SlideNode, 'animationSteps'> =>
  steps === undefined
    ? {}
    : {
        animationSteps: steps.map((s) => ({
          elementIds: s.ids,
          ...(s.trigger ? { trigger: s.trigger } : {}),
        })),
      };

describe('slideSequence', () => {
  const doc = {
    slides: [{}, {}, {}, {}] as never[],
    customShows: [
      { name: 'Short', slideIndices: [3, 1, 9, -1] },
      { name: 'Empty', slideIndices: [] },
    ],
  };

  it('returns every slide for All slides or an unknown show', () => {
    expect(slideSequence(doc, null)).toEqual([0, 1, 2, 3]);
    expect(slideSequence(doc, 'Missing')).toEqual([0, 1, 2, 3]);
  });

  it('keeps custom show order and drops out-of-range indices', () => {
    expect(slideSequence(doc, 'Short')).toEqual([3, 1]);
  });

  it('falls back to all slides when a show resolves to nothing', () => {
    expect(slideSequence(doc, 'Empty')).toEqual([0, 1, 2, 3]);
  });
});

describe('build step groups', () => {
  it('merges withPrevious/afterPrevious steps into the preceding click step', () => {
    const groups = buildStepGroups(
      slide([{ ids: ['a'] }, { ids: ['b'], trigger: 'withPrevious' }, { ids: ['c'], trigger: 'click' }]),
    );
    expect(groups).toEqual([['a', 'b'], ['c']]);
  });

  it('hides elements that are not yet revealed', () => {
    const groups = [['a'], ['b', 'c']];
    expect([...hiddenBuildElementIds(groups, 0)]).toEqual(['a', 'b', 'c']);
    expect([...hiddenBuildElementIds(groups, 1)]).toEqual(['b', 'c']);
    expect(hiddenBuildElementIds(groups, 2).size).toBe(0);
  });
});

describe('playback transitions', () => {
  const slides = [slide([{ ids: ['a'] }, { ids: ['b'] }]), slide(), slide([{ ids: ['c'] }])];
  const ctx = (over: Partial<PlaybackContext> = {}): PlaybackContext => ({
    sequence: [0, 1, 2],
    slides,
    loop: false,
    stepsEnabled: true,
    ...over,
  });

  it('reveals each step before advancing to the next slide', () => {
    let pos = { slideIndex: 0, step: 0 };
    pos = advancePlayback(ctx(), pos);
    expect(pos).toEqual({ slideIndex: 0, step: 1 });
    pos = advancePlayback(ctx(), pos);
    expect(pos).toEqual({ slideIndex: 0, step: 2 });
    pos = advancePlayback(ctx(), pos);
    expect(pos).toEqual({ slideIndex: 1, step: 0 });
  });

  it('steps backward through builds, then to the previous slide fully built', () => {
    expect(retreatPlayback(ctx(), { slideIndex: 2, step: 1 })).toEqual({ slideIndex: 2, step: 0 });
    expect(retreatPlayback(ctx(), { slideIndex: 2, step: 0 })).toEqual({ slideIndex: 1, step: 0 });
    expect(retreatPlayback(ctx(), { slideIndex: 1, step: 0 })).toEqual({ slideIndex: 0, step: 2 });
  });

  it('ignores builds when steps are disabled', () => {
    expect(advancePlayback(ctx({ stepsEnabled: false }), { slideIndex: 0, step: 0 })).toEqual({
      slideIndex: 1,
      step: 0,
    });
  });

  it('follows a custom show sequence and stops at its ends unless looping', () => {
    const show = ctx({ sequence: [2, 0] });
    expect(advancePlayback(show, { slideIndex: 2, step: 1 })).toEqual({ slideIndex: 0, step: 0 });
    const end = { slideIndex: 0, step: 2 };
    expect(advancePlayback(show, end)).toEqual(end);
    expect(advancePlayback({ ...show, loop: true }, end)).toEqual({ slideIndex: 2, step: 0 });
    expect(retreatPlayback({ ...show, loop: true }, { slideIndex: 2, step: 0 })).toEqual({
      slideIndex: 0,
      step: 2,
    });
  });
});
