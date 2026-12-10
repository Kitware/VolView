import type {
  CollectionKey,
  DicomCollection,
  InstanceFacts,
} from './planDicomCollections';

export type CommittedCollection = {
  id: string;
  /** The facts objects the planner was given, matched by identity. */
  members: readonly InstanceFacts[];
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
    const members = new Set(collection.members);
    const held = committedIds.find((committed) =>
      committed.members.every((facts) => members.has(facts))
    );
    const id = held !== undefined ? held.id : mint(collection.key, taken);
    taken.add(id);
    return { ...collection, id };
  });
}
