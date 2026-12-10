import { describe, expect, it } from 'vitest';
import { getDatasetTag } from '../../metadata/datasetAccess';
import { Tags } from '../../metadata/dicomTags';
import type { Instance } from '../../instance/readInstance';
import { instanceFor } from '@/tests/dicomDataset';
import {
  emptyRegistry,
  forgetCollection,
  instanceIdentity,
  type InstanceKey,
} from '../instanceRegistry';
import { registerInstances } from '@/tests/dicomVolumeFixtures';
import {
  mergingInstances,
  splittingInstances,
  tilt,
} from '@/tests/dicomOrientationFixtures';
import {
  OTHER_SERIES_UID,
  SERIES_UID,
  sliceDataset,
  type SliceOptions,
} from './sliceFixture';

const slice = (options: SliceOptions = {}) =>
  instanceFor(sliceDataset(options));

const sopsOf = (instances: readonly Instance[]) =>
  instances.map((instance) =>
    getDatasetTag(instance.dataset, Tags.SOPInstanceUID)
  );

/** A slice without a SOP Instance UID, identified by its registry key. */
const keyed = (z: number, key: string) => ({
  ...slice({ sop: null, z }),
  key,
});

const updateHolding = <T extends { members: readonly Instance[] }>(
  updates: readonly T[],
  sop: string
) => updates.find((update) => sopsOf(update.members).includes(sop))!;

/** Registers batches in order, keeping each returned state as a store would. */
const registerAll = (batches: Instance[][], initial = emptyRegistry) =>
  batches.reduce(
    (results, batch) => [
      ...results,
      registerInstances(results.at(-1)?.state ?? initial, batch),
    ],
    [] as ReturnType<typeof registerInstances>[]
  );

const lastUpdates = (batches: Instance[][]) =>
  registerAll(batches).at(-1)!.updates;

const acquisition = (number: string, zs: number[], orientation?: string) =>
  zs.map((z) =>
    slice({
      sop: `${number}-${z}`,
      z,
      orientation,
      tags: { [Tags.AcquisitionNumber]: number },
    })
  );

describe('pure instance registry', () => {
  it('orders a series into one collection whose members align with the plan', () => {
    const [a, b, c] = [0, 1, 2].map((z) => slice({ sop: `s${z}`, z }));

    const [update] = lastUpdates([[c, a, b]]);

    expect(update.members).toEqual([a, b, c]);
    expect(update.collection.members.map((m) => m.sopInstanceUid)).toEqual(
      sopsOf(update.members)
    );
    expect(update.id.startsWith(SERIES_UID)).toBe(true);
  });

  it('keeps every saved volume apart once separating two lets others meet', () => {
    const stack = (name: string, tags: Record<string, string>, zs: number[]) =>
      zs.map((z) => slice({ sop: `${name}-${z}`, z, tags }));
    const saved = [
      stack('x', { [Tags.AcquisitionNumber]: '1' }, [0, 1, 2]),
      stack('y', { [Tags.AcquisitionNumber]: '2' }, [3, 4, 5]),
      stack(
        'm1',
        { [Tags.AcquisitionNumber]: '3', [Tags.SliceThickness]: '1' },
        [0, 1, 2]
      ),
      stack(
        'm2',
        { [Tags.AcquisitionNumber]: '3', [Tags.SliceThickness]: '2' },
        [3, 4, 5]
      ),
    ];

    const { updates } = registerInstances(emptyRegistry, saved.flat(), saved);

    expect(updates.map(({ members }) => sopsOf(members)).sort()).toEqual(
      saved.map(sopsOf).sort()
    );
  });

  it('reports the saved volumes that landed inside a larger collection', () => {
    const series = (name: string, uid: string) => (zs: number[]) =>
      zs.map((z) => slice({ sop: `${name}${z}`, z, series: uid }));
    const enclosing = series('e', '1.2.826.0.1.3680043.9.11');
    const exact = series('x', '1.2.826.0.1.3680043.9.12');
    const split = series('s', '1.2.826.0.1.3680043.9.13');
    const loaded = registerInstances(emptyRegistry, [
      ...enclosing([0, 1, 2, 3]),
      ...exact([0, 1]),
      ...split([0, 1]),
    ]);
    const saved = [enclosing([1, 2]), exact([0, 1]), split([1, 2, 3])];

    const restored = registerInstances(loaded.state, saved.flat(), saved);

    expect(
      restored.updates.map(({ members }) => sopsOf(members)).sort()
    ).toEqual([
      ['e0', 'e1', 'e2', 'e3'],
      ['s0', 's1'],
      ['s2', 's3'],
      ['x0', 'x1'],
    ]);
    expect(restored.enclosedSavedVolumes).toEqual([0]);
  });

  // Anonymizers and phantom protocols can reuse one series' UIDs in another study.
  it.each([
    ['its own', 'b'],
    ['the same', 'a'],
  ])(
    'plans a series uid reused in another study, with %s SOP uids, apart',
    (_name, prefix) => {
      const study = (uid: string, sop: string) =>
        [0, 1, 2].map((z) =>
          slice({
            sop: `${sop}${z}`,
            z,
            tags: { [Tags.StudyInstanceUID]: uid },
          })
        );
      const first = study('1.2.3.1', 'a');
      const second = study('1.2.3.2', prefix);

      const [initial, reused] = registerAll([first, second]);

      expect(reused.updates.map((update) => update.members)).toEqual([second]);
      expect(reused.updates[0].id).not.toBe(initial.updates[0].id);
      expect(reused.updates[0].id.startsWith(SERIES_UID)).toBe(true);
    }
  );

  it.each([
    ['one batch', [[0, 1, 2]]],
    ['a late earlier slice', [[1, 2], [0]]],
    ['one at a time', [[2], [0], [1]]],
  ])('keeps one id and one ordering when loaded as %s', (_name, zs) => {
    const slices = [0, 1, 2].map((z) => slice({ sop: `b${z}`, z }));
    const once = lastUpdates([slices]);

    const batched = lastUpdates(zs.map((batch) => batch.map((z) => slices[z])));

    expect(batched).toHaveLength(1);
    expect(batched[0].id).toBe(once[0].id);
    expect(batched[0].members).toEqual(slices);
  });

  it('takes an identical copy of a registered SOP Instance UID as its member', () => {
    const original = slice({ sop: 'same', z: 0 });
    const resupplied = slice({ sop: 'same', z: 0 });

    const [first, second] = registerAll([[original], [resupplied]]);

    expect(second.updates[0].id).toBe(first.updates[0].id);
    expect(second.updates[0].unchanged).toBe(true);
    expect(second.updates[0].members).toHaveLength(1);
    expect(second.updates[0].members[0]).toBe(resupplied);
    expect(second.conflicting).toEqual([]);
  });

  it('marks a collection resupplied only when a copy replaces an unloaded member', () => {
    const original = slice({ sop: 'same', z: 0 });
    const first = registerInstances(emptyRegistry, [original]);
    const again = (staying: ReadonlySet<InstanceKey>) =>
      registerInstances(
        first.state,
        [slice({ sop: 'same', z: 0 })],
        [],
        staying
      ).updates[0];

    const unloaded = again(new Set());
    const loaded = again(new Set([instanceIdentity(original)]));

    expect([unloaded.unchanged, unloaded.resupplied]).toEqual([true, true]);
    expect([loaded.unchanged, loaded.resupplied]).toEqual([true, false]);
    expect(loaded.members[0]).toBe(original);
    expect(
      registerInstances(first.state, [original]).updates[0].resupplied
    ).toBe(false);
  });

  it('reports a conflicting copy under a registered UID and keeps the first', () => {
    const original = slice({ sop: 'same', z: 0 });
    const conflicting = slice({ sop: 'same', z: 1 });
    const added = slice({ sop: 'added', z: 2 });

    const second = registerAll([[original], [conflicting, added]])[1];

    expect(second.conflicting).toHaveLength(1);
    expect(second.conflicting[0]).toBe(conflicting);
    expect(second.updates[0].members).toEqual([original, added]);
    expect(second.updates[0].members[0]).toBe(original);
    expect(second.updates[0].supplied).toEqual([added]);
  });

  it('reports a copy of a registered UID in another SOP Class as conflicting and keeps the first', () => {
    const asClass = (sopClass: string) =>
      slice({ sop: 'same', z: 0, tags: { [Tags.SOPClassUID]: sopClass } });
    const ultrasound = asClass('1.2.840.10008.5.1.4.1.1.3.1');
    const secondaryCapture = asClass('1.2.840.10008.5.1.4.1.1.7');

    const second = registerAll([[ultrasound], [secondaryCapture]])[1];

    expect(second.conflicting).toEqual([secondaryCapture]);
    expect(second.updates).toEqual([]);
    // The first copy's facts stand, so another copy of it does not conflict.
    expect(
      registerInstances(second.state, [asClass('1.2.840.10008.5.1.4.1.1.3.1')])
        .conflicting
    ).toEqual([]);
  });

  it('reports a copy that differs under a registered key and keeps the first', () => {
    const original = keyed(0, 'url');
    const changed = keyed(1, 'url');
    const added = keyed(2, 'other');

    const second = registerAll([[original], [changed, added]])[1];

    expect(second.conflicting).toHaveLength(1);
    expect(second.conflicting[0]).toBe(changed);
    expect(second.updates[0].members).toEqual([original, added]);
    expect(second.updates[0].members[0]).toBe(original);
  });

  it('leaves out a collection the batch brought only conflicting copies for', () => {
    const original = slice({ sop: 'same', z: 0 });

    const second = registerAll([[original], [slice({ sop: 'same', z: 1 })]])[1];

    expect(second.conflicting).toHaveLength(1);
    expect(second.updates).toEqual([]);
  });

  it('names the identical copy a batch brings after a conflicting one', () => {
    const original = slice({ sop: 'same', z: 0 });
    const conflicting = slice({ sop: 'same', z: 1 });
    const identical = slice({ sop: 'same', z: 0 });

    const second = registerAll([[original], [conflicting, identical]])[1];

    expect(second.conflicting).toHaveLength(1);
    expect(second.conflicting[0]).toBe(conflicting);
    expect(second.updates[0].members[0]).toBe(identical);
    expect(second.updates[0].supplied).toHaveLength(1);
    expect(second.updates[0].supplied[0]).toBe(identical);
  });

  it('names the copies a batch brings in member order, those of staying members too', () => {
    const [a, b] = [0, 1].map((z) => slice({ sop: `s${z}`, z }));
    const first = registerInstances(emptyRegistry, [a, b]);
    const copies = [1, 0].map((z) => slice({ sop: `s${z}`, z }));
    const added = slice({ sop: 's2', z: 2 });

    const [update] = registerInstances(
      first.state,
      [...copies, added, slice({ sop: 's0', z: 0 })],
      [],
      new Set([instanceIdentity(a)])
    ).updates;

    expect(update.members).toEqual([a, copies[0], added]);
    expect(update.members[0]).toBe(a);
    expect(update.supplied).toHaveLength(3);
    expect(update.supplied[0]).toBe(copies[1]);
    expect(update.supplied[1]).toBe(copies[0]);
    expect(update.supplied[2]).toBe(added);
  });

  it('identifies instances without a UID by object', () => {
    const first = slice({ sop: null, z: 0 });
    const second = slice({ sop: null, z: 1 });

    const results = registerAll([[first, second, first], [first]]);

    expect(results[0].updates[0].members).toEqual([first, second]);
    expect(results[1].updates[0].members).toEqual([first, second]);
  });

  it('identifies instances without a UID by key when they have one', () => {
    const first = keyed(0, 'file-0');
    const second = keyed(1, 'file-1');
    const copy = keyed(0, 'file-0');

    const results = registerAll([[first, second], [copy]]);

    expect(results[1].updates[0].members).toEqual([copy, second]);
    expect(results[1].updates[0].members[0]).toBe(copy);
    expect(results[1].updates[0].resupplied).toBe(true);
  });

  it('never takes a key for a UID', () => {
    const uid = slice({ sop: '1.2.3', z: 0 });
    const byKey = keyed(1, '1.2.3');

    const [update] = lastUpdates([[uid, byKey]]);

    expect(update.members).toEqual([uid, byKey]);
  });

  it.each([
    { sop: '  a  ', series: `  ${SERIES_UID}  ` },
    { sop: '1.2.3\0\0', series: SERIES_UID },
    { sop: 'a', series: '   ' },
  ])('recognizes a copy of the padded identity %j', (identity) => {
    const copy = slice(identity);

    const [update] = lastUpdates([[slice(identity)], [copy]]);

    expect(update.members).toHaveLength(1);
    expect(update.members[0]).toBe(copy);
    expect(update.unchanged).toBe(true);
  });

  it.each([
    { sop: null, series: null },
    { sop: '', series: SERIES_UID },
    { sop: '   ', series: '' },
  ])('never merges copies of the blank identity %j', (identity) => {
    const [update] = lastUpdates([[slice(identity), slice(identity)]]);

    expect(update.members).toHaveLength(2);
  });

  it('keeps anonymous clip ownership stable after deletion and another import', () => {
    const clips = [0, 1, 2].map(() =>
      slice({ sop: null, tags: { [Tags.NumberOfFrames]: '3' } })
    );
    const before = registerInstances(emptyRegistry, clips.slice(0, 2));
    const idOf = (clip: Instance) =>
      before.updates.find((update) => update.members[0] === clip)!.id;

    const after = registerInstances(
      forgetCollection(before.state, idOf(clips[0])),
      [clips[2]]
    );
    const again = registerInstances(after.state, [clips[1], clips[0]]);

    expect(
      again.updates.map(({ id, members, unchanged }) => [
        id,
        members[0],
        unchanged,
      ])
    ).toContainEqual([idOf(clips[1]), clips[1], true]);
    expect(
      again.updates.find((update) => update.members[0] === clips[0])!.unchanged
    ).toBe(false);
  });

  it('does not confuse a numeric UID with an anonymous clip identity', () => {
    const clips = ['1', null].map((sop) =>
      slice({ sop, tags: { [Tags.NumberOfFrames]: '2' } })
    );

    const updates = lastUpdates([clips]);

    expect(updates).toHaveLength(2);
    expect(new Set(updates.map((update) => update.id)).size).toBe(2);
    expect(new Set(updates.flatMap((update) => update.members))).toEqual(
      new Set(clips)
    );
  });

  it('keeps slices with absent and explicit single-frame counts in one volume', () => {
    const [update] = lastUpdates([
      [
        slice({ sop: 'first', z: 0 }),
        slice({ sop: 'second', z: 1, tags: { [Tags.NumberOfFrames]: '1' } }),
      ],
    ]);

    expect(update.members).toHaveLength(2);
    expect(update.collection.reconstruction.sliceSpacing).toBe(1);
  });

  it('splits one batch of incompatible instances into two collections', () => {
    const scout = slice({ sop: 'scout', rows: '8', z: 0 });
    const slices = [slice({ sop: 'a', z: 0 }), slice({ sop: 'b', z: 1 })];

    const updates = lastUpdates([[scout, ...slices]]);

    expect(updates.map((update) => sopsOf(update.members)).sort()).toEqual([
      ['a', 'b'],
      ['scout'],
    ]);
    expect(new Set(updates.map((update) => update.id)).size).toBe(2);
    updates.forEach((update) =>
      expect(update.id.startsWith(SERIES_UID)).toBe(true)
    );
  });

  it.each([
    ['one plane', [0, 0]],
    ['two planes', [0, 1]],
  ])('plans single-frame SEG objects on %s apart', (_name, zs) => {
    const segs = zs.map((z, index) =>
      slice({ sop: `seg-${index}`, z, modality: 'SEG' })
    );

    const updates = lastUpdates([segs]);

    expect(updates.map((update) => sopsOf(update.members)).sort()).toEqual([
      ['seg-0'],
      ['seg-1'],
    ]);
  });

  it('keeps loaded collections apart when a bridging instance would merge them', () => {
    const { between, straight, tilted } = mergingInstances(slice);

    const [first, second] = registerAll([[straight, tilted], [between]]);

    expect(first.updates).toHaveLength(2);
    expect(second.updates).toHaveLength(1);
    expect(second.updates[0].members).toEqual([between]);
    expect(first.updates.map((update) => update.id)).not.toContain(
      second.updates[0].id
    );
  });

  it('keeps a loaded collection whole when a later instance would split it', () => {
    const { splitter, straight, near } = splittingInstances(slice);

    const [first, split, again] = registerAll([
      [straight, near],
      [splitter],
      [straight, near, splitter],
    ]);

    const [loaded] = first.updates;
    expect(
      split.updates.map(({ members, unchanged, collection }) => [
        members,
        unchanged,
        collection.warnings,
      ])
    ).toEqual([
      [[straight, near], true, [expect.stringMatching(/later files of its/)]],
      [[splitter], false, []],
    ]);
    const [kept, opened] = split.updates;
    expect(kept.id).toBe(loaded.id);
    expect(opened.id).not.toBe(loaded.id);
    expect(
      again.updates.map(({ id, members, unchanged }) => [
        id,
        members,
        unchanged,
      ])
    ).toEqual([
      [loaded.id, [straight, near], true],
      [opened.id, [splitter], true],
    ]);
  });

  it('grows a collection of the series that a kept collection does not involve', () => {
    const { splitter, straight, near } = splittingInstances(slice);
    const scout = (z: number) => slice({ sop: `scout-${z}`, rows: '8', z });
    const [first, second, third] = registerAll([
      [straight, near, scout(0)],
      [splitter, scout(1)],
      [scout(2)],
    ]);
    const scoutId = updateHolding(first.updates, 'scout-0').id;

    const scoutsOf = ({ updates }: typeof first) =>
      sopsOf(updates.find((update) => update.id === scoutId)!.members);
    expect(scoutsOf(second)).toEqual(['scout-0', 'scout-1']);
    expect(scoutsOf(third)).toEqual(['scout-0', 'scout-1', 'scout-2']);
    expect(
      second.updates.map((update) => sopsOf(update.members))
    ).toContainEqual(['sop-1']);
  });

  it('grows the collection that opened beside a kept one', () => {
    const { splitter, straight, near } = splittingInstances(slice);
    const later = slice({ sop: 'sop-0', z: 3, orientation: tilt(-0.005) });

    const [first, split, grown] = registerAll([
      [straight, near],
      [splitter],
      [later],
    ]);

    const opened = split.updates.find((update) =>
      update.members.includes(splitter)
    )!;
    expect(
      grown.updates.map(({ id, members }) => [id, sopsOf(members)])
    ).toEqual([[opened.id, ['sop-1', 'sop-0']]]);
    expect(first.updates[0].id).not.toBe(opened.id);
  });

  it('grows the collection that opened beside a kept one while both are separated', () => {
    // One volume of two passes that do not overlap yet; later slices of both
    // passes make them overlap, which also separates the volume beside it.
    const [first, beside, grown] = registerAll([
      [...acquisition('1', [0]), ...acquisition('2', [2])],
      [...acquisition('1', [2]), ...acquisition('2', [0])],
      acquisition('1', [4]),
    ]);

    const opened = updateHolding(beside.updates, '2-0');
    expect(
      grown.updates.map(({ id, members }) => [id, sopsOf(members)])
    ).toEqual([[opened.id, ['2-0', '1-2', '1-4']]]);
    expect(opened.id).not.toBe(first.updates[0].id);
  });

  it('says how each collection differs from what was committed', () => {
    const [a, b] = [0, 1].map((z) => slice({ sop: `c${z}`, z }));

    const changes = registerAll([[a], [slice({ sop: 'c0', z: 0 })], [b]]).map(
      ({ updates }) => updates.map((update) => update.unchanged)
    );

    expect(changes).toEqual([[false], [true], [false]]);
  });

  it('reports a collection a sibling relabeled without calling its volume changed', () => {
    const [first, second] = registerAll([
      acquisition('1', [0, 2]),
      acquisition('2', [0.5, 2.5]),
    ]);

    expect(first.updates[0].collection.label).toBeUndefined();
    expect(
      second.updates.map(({ id, unchanged, collection }) => [
        id === first.updates[0].id,
        unchanged,
        collection.label,
      ])
    ).toEqual([
      [true, true, 'acquisition 1'],
      [false, false, 'acquisition 2'],
    ]);
  });

  it('reports a collection whose label another pixel shape changed, and leaves an untouched one out', () => {
    const scout = slice({ sop: 'scout', rows: '8' });

    const [first, second, third] = registerAll([
      acquisition('1', [0, 2]),
      [scout],
      acquisition('2', [0.5, 2.5]),
    ]);

    expect(
      second.updates
        .map(({ members, unchanged, collection }) => [
          sopsOf(members),
          unchanged,
          collection.label,
        ])
        .sort()
    ).toEqual([
      [['1-0', '1-2'], true, 'rows 4'],
      [['scout'], false, 'rows 8'],
    ]);
    expect(
      third.updates.map((update) => sopsOf(update.members))
    ).not.toContainEqual(['scout']);
    const relabeled = third.updates.find(
      (update) => update.id === first.updates[0].id
    )!;
    expect(sopsOf(relabeled.members)).toEqual(['1-0', '1-2']);
    expect(relabeled.collection.label).toBe('rows 4, acquisition 1');
  });

  // The positions of the two passes already earned their separation; a later
  // slice nothing spatial can be said about must not undo it.
  it('keeps two separated acquisitions when a positionless instance arrives later', () => {
    const passes = [
      ...acquisition('1', [0, 2, 4]),
      ...acquisition('2', [0.5, 2.5, 4.5]),
    ];
    const blind = slice({ sop: 'blind', z: null, instanceNumber: 9 });

    const [separated, later, again] = registerAll([passes, [blind], passes]);

    expect(separated.updates).toHaveLength(2);
    expect(later.updates.map((update) => sopsOf(update.members))).toEqual([
      ['blind'],
    ]);
    expect(
      again.updates.map(({ id, members, unchanged }) => [
        id,
        members,
        unchanged,
      ])
    ).toEqual(separated.updates.map(({ id, members }) => [id, members, true]));
  });

  it('keeps an anonymous volume when a later pass separates it', () => {
    const anonymous = (number: string, zs: number[]) =>
      zs.map((z) =>
        slice({ sop: null, z, tags: { [Tags.AcquisitionNumber]: number } })
      );
    const first = anonymous('1', [0, 2, 4]);

    const [before, after] = registerAll([
      first,
      anonymous('2', [0.5, 2.5, 4.5]),
    ]);

    const kept = after.updates.find((update) =>
      update.members.includes(first[0])
    )!;
    expect([kept.id, kept.members, kept.unchanged]).toEqual([
      before.updates[0].id,
      first,
      true,
    ]);
  });

  it('keeps the volumes a deleted pass had separated apart', () => {
    const [separated] = registerAll([
      [
        ...acquisition('1', [0, 2, 4]),
        ...acquisition('2', [1, 3, 5]),
        ...acquisition('3', [10, 12, 14]),
      ],
    ]);
    const idOf = (sop: string) => updateHolding(separated.updates, sop).id;

    const later = registerInstances(
      forgetCollection(separated.state, idOf('2-1')),
      [...acquisition('1', [0]), ...acquisition('3', [10])]
    );

    expect(
      later.updates.map(({ id, members, unchanged, collection }) => [
        id,
        sopsOf(members),
        unchanged,
        collection.label,
      ])
    ).toEqual([
      [idOf('1-0'), ['1-0', '1-2', '1-4'], true, 'acquisition 1'],
      [idOf('3-10'), ['3-10', '3-12', '3-14'], true, 'acquisition 3'],
    ]);
  });

  it('leaves a pass out of the updates when a sibling pass outnumbers its axes', () => {
    // Within the orientation tolerance, so one bucket, but leaning the normal.
    const tilted = '1\\0\\0\\0\\0.99995\\0.0099998';

    const [first, second] = registerAll([
      [...acquisition('1', [0, 2]), ...acquisition('2', [0.5, 2.5], tilted)],
      acquisition('2', [4.5], tilted),
    ]);

    const passTwo = updateHolding(first.updates, '2-0.5');
    expect(first.updates).toHaveLength(2);
    expect(
      second.updates.map(({ id, members, collection }) => [
        id,
        sopsOf(members),
        collection.orientation,
      ])
    ).toEqual([
      [passTwo.id, ['2-0.5', '2-2.5', '2-4.5'], passTwo.collection.orientation],
    ]);
  });

  it('plans series independently', () => {
    const first = slice({ sop: 'a', series: SERIES_UID });
    const second = slice({ sop: 'b', series: OTHER_SERIES_UID });

    const updates = lastUpdates([[first, second]]);

    expect(updates.map((update) => update.members)).toEqual([
      [first],
      [second],
    ]);
  });

  it('leaves the input state untouched, so discarding a result undoes it', () => {
    const kept = slice({ sop: 'a', z: 0 });
    const { state } = registerInstances(emptyRegistry, [kept]);

    // Kept in the state, this copy would make the retry a conflict.
    registerInstances(state, [slice({ sop: 'b', z: 2 })]);
    const retried = slice({ sop: 'b', z: 1 });
    const { updates } = registerInstances(state, [retried]);

    expect(updates[0].members).toHaveLength(2);
    expect(updates[0].members[0]).toBe(kept);
    expect(updates[0].members[1]).toBe(retried);
  });

  it('forgets a collection so a re-import plans it afresh under the same id', () => {
    const scout = slice({ sop: 'scout', rows: '8' });
    const kept = slice({ sop: 'kept' });
    const { state, updates } = registerInstances(emptyRegistry, [scout, kept]);
    const scoutId = updates.find((update) => update.members[0] === scout)!.id;

    const forgotten = forgetCollection(state, scoutId);
    // Still registered, a scout moved like this would be a conflict.
    const resupplied = slice({ sop: 'scout', rows: '8', z: 3 });
    const again = registerInstances(forgotten, [
      resupplied,
      slice({ sop: 'kept' }),
    ]);

    const membersOf = (sop: string) =>
      again.updates.find((update) => sopsOf(update.members)[0] === sop)!
        .members;
    expect(membersOf('scout')).toHaveLength(1);
    expect(membersOf('scout')[0]).toBe(resupplied);
    expect(membersOf('kept')).toHaveLength(1);
    expect(again.conflicting).toEqual([]);
    expect(again.updates.map((update) => update.id)).toContain(scoutId);
    expect(forgetCollection(forgotten, 'unknown')).toBe(forgotten);
  });

  it('drops an emptied series from the state', () => {
    const only = slice();
    const { state, updates } = registerInstances(emptyRegistry, [only]);
    const forgotten = forgetCollection(state, updates[0].id);
    expect(forgotten.size).toBe(0);
  });
});
