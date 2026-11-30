import { describe, it, expect } from 'vitest';
import { assignIds, encodeCollectionKey } from '../assignCollectionIds';
import { instanceKey } from '../instanceKey';
import { ORIENTATION_TOLERANCE } from '../orientation';
import { planDicomCollections } from '../planDicomCollections';
import type { CollectionKey, DicomCollection } from '../planDicomCollections';
import { Tags } from '../../metadata/dicomTags';
import { sliceFacts } from './sliceFixture';
import {
  IDENTITY_ORIENTATION,
  makeFacts,
  tiltedOrientation,
} from './instanceFactsFixture';

const SERIES_KEY = 'series-1';

// A second orientation row rotation the bucketing tolerance still accepts.
const WITHIN_TOLERANCE = Math.acos(1 - ORIENTATION_TOLERANCE / 2);

const keyOf = (orientation: string): CollectionKey => ({
  seriesKey: SERIES_KEY,
  parts: [
    ['seriesNumber', '1'],
    ['sliceThickness', '1'],
    ['orientation', orientation],
  ],
});

const collectionOf = (
  uids: Array<string | undefined>,
  key = keyOf('1,0,0,0,1,0')
): DicomCollection => ({
  key,
  members: uids.map((uid) => makeFacts(uid)),
  reconstruction: { kind: 'regular' },
  orientation: [1, 0, 0, 0, 1, 0],
  warnings: [],
});

const idsOf = (collections: Array<{ id: string }>) =>
  collections.map((c) => c.id);

describe('encodeCollectionKey', () => {
  it('keeps a series apart from another whose key ends in the separator', () => {
    const plain: CollectionKey = {
      seriesKey: SERIES_KEY,
      parts: [
        ['rows', '4'],
        ['columns', '8'],
      ],
    };
    const smuggled: CollectionKey = {
      seriesKey: `${SERIES_KEY}|rows=4`,
      parts: [['columns', '8']],
    };

    expect(encodeCollectionKey(smuggled)).not.toBe(encodeCollectionKey(plain));
  });
});

describe('assignIds', () => {
  it('mints the encoded key when nothing is committed', () => {
    const collection = collectionOf(['a', 'b']);

    const collections = assignIds([collection], []);

    expect(collections[0].id).toBe(encodeCollectionKey(collection.key));
  });

  it('mints ids that encode absent facts as empty values', () => {
    const pass = (acquisition: string, zs: number[]) =>
      zs.map((z) =>
        sliceFacts({
          sop: `${acquisition}.${z}`,
          z,
          tags: {
            [Tags.AcquisitionNumber]: acquisition,
            [Tags.SamplesPerPixel]: '',
          },
        })
      );
    const unplaced = sliceFacts({
      sop: '9',
      orientation: null,
      tags: { [Tags.SamplesPerPixel]: '' },
    });

    const collections = assignIds(
      planDicomCollections({
        seriesKey: SERIES_KEY,
        instances: [...pass('1', [0, 1, 2]), ...pass('2', [0, 1, 2]), unplaced],
      }),
      []
    );

    expect(idsOf(collections)).toEqual([
      'series-1|rows=4|columns=4|samplesPerPixel=|numberOfFrames=1|orientation=1%2C0%2C0%2C0%2C1%2C0|acquisition=1|phase=|echo=|b-value=|sequence=|thickness=|series=|date=',
      'series-1|rows=4|columns=4|samplesPerPixel=|numberOfFrames=1|orientation=1%2C0%2C0%2C0%2C1%2C0|acquisition=2|phase=|echo=|b-value=|sequence=|thickness=|series=|date=',
      'series-1|rows=4|columns=4|samplesPerPixel=|numberOfFrames=1|orientation=|acquisition=|phase=|echo=|b-value=|sequence=|thickness=|series=1|date=|geometry=unreadable',
    ]);
  });

  it('keeps the committed id when key and members are unchanged', () => {
    const collection = collectionOf(['a', 'b']);
    const committed = [{ id: 'visible-1', memberKeys: ['a', 'b'] }];

    const collections = assignIds([collection], committed);

    expect(collections[0].id).toBe('visible-1');
  });

  it('keeps the committed id when a later batch changes the bucket key', () => {
    // A lower-sorting SOP UID takes over as the orientation bucket's
    // representative, so the second batch keys the same dataset differently.
    const firstBatch = [
      makeFacts('uid-m', {
        orientation: IDENTITY_ORIENTATION,
        projectedPosition: 0,
      }),
      makeFacts('uid-n', {
        orientation: IDENTITY_ORIENTATION,
        projectedPosition: 1,
      }),
    ];
    const newcomer = makeFacts('uid-a', {
      orientation: tiltedOrientation(WITHIN_TOLERANCE),
      projectedPosition: 2,
    });

    const before = assignIds(
      planDicomCollections({ seriesKey: SERIES_KEY, instances: firstBatch }),
      []
    );
    const committed = before.map((collection) => ({
      id: collection.id,
      memberKeys: collection.members.map(instanceKey),
    }));
    const after = assignIds(
      planDicomCollections({
        seriesKey: SERIES_KEY,
        instances: [...firstBatch, newcomer],
      }),
      committed
    );

    expect(after).toHaveLength(1);
    expect(encodeCollectionKey(after[0].key)).not.toBe(
      encodeCollectionKey(before[0].key)
    );
    expect(after[0].id).toBe(before[0].id);
    expect(after[0].id).not.toBe(encodeCollectionKey(after[0].key));
  });

  it('mints for a collection holding only part of a committed one', () => {
    const collection = collectionOf(['a', 'b', 'c']);
    const committed = [{ id: 'visible-1', memberKeys: ['a', 'b', 'c', 'd'] }];

    const collections = assignIds([collection], committed);

    expect(collections[0].id).toBe(encodeCollectionKey(collection.key));
  });

  it('mints when nothing overlaps, without reusing a committed id', () => {
    const collection = collectionOf(['a']);
    const committed = [{ id: 'visible-1', memberKeys: ['x', 'y'] }];

    const collections = assignIds([collection], committed);

    expect(collections[0].id).not.toBe('visible-1');
    expect(collections[0].id).toBe(encodeCollectionKey(collection.key));
  });

  it('never mints an id already taken by a committed collection', () => {
    const collection = collectionOf(['a']);
    const committed = [
      {
        id: encodeCollectionKey(collection.key),
        memberKeys: ['x'],
      },
    ];

    const collections = assignIds([collection], committed);

    expect(collections[0].id).not.toBe(committed[0].id);
  });

  it('claims a committed collection beside members without a SOP Instance UID', () => {
    const collection = collectionOf([undefined, 'a']);
    const committed = [{ id: 'visible-1', memberKeys: ['a'] }];

    const collections = assignIds([collection], committed);

    expect(collections[0].id).toBe('visible-1');
  });

  it('claims through members without a SOP Instance UID by their identity', () => {
    const collection = collectionOf([undefined, undefined]);
    const committed = [
      { id: 'visible-1', memberKeys: [instanceKey(collection.members[0])] },
    ];

    expect(idsOf(assignIds([collection], committed))).toEqual(['visible-1']);
    expect(
      idsOf(assignIds([collectionOf([undefined, undefined])], committed))
    ).not.toEqual(['visible-1']);
  });
});
