import type { CollectionKey, DicomCollection } from './planDicomCollections';
import { instanceKey } from './instanceKey';

export type CommittedCollection = {
  id: string;
  /** The instanceKey of each member, so members without a SOP Instance UID count too. */
  memberKeys: string[];
};

// The series key is escaped because mint only de-duplicates within a series.
export function encodeCollectionKey(key: CollectionKey) {
  return [
    encodeURIComponent(key.seriesKey),
    ...key.parts.map(
      ([rule, value]) => `${rule}=${encodeURIComponent(value ?? '')}`
    ),
  ].join('|');
}

const keysOf = (collection: DicomCollection) =>
  new Set(collection.members.map(instanceKey));

const mint = (key: CollectionKey, taken: Set<string>) => {
  const base = encodeCollectionKey(key);
  if (!taken.has(base)) return base;
  const next = (suffix: number): string => {
    const candidate = `${base}~${suffix}`;
    return taken.has(candidate) ? next(suffix + 1) : candidate;
  };
  return next(2);
};

/**
 * Carries a committed ID over to the collection holding all of its members;
 * mints a fresh ID from the key otherwise.
 */
export function assignIds(
  planned: DicomCollection[],
  committedIds: CommittedCollection[]
) {
  const taken = new Set(committedIds.map((committed) => committed.id));

  return planned.map((collection) => {
    const keys = keysOf(collection);
    const held = committedIds.find(({ memberKeys }) =>
      memberKeys.every((key) => keys.has(key))
    );
    const id = held !== undefined ? held.id : mint(collection.key, taken);
    taken.add(id);
    return { ...collection, id };
  });
}
