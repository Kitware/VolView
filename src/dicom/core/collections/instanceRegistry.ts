import type { Instance } from '../instance/readInstance';
import { getDatasetText } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import {
  compareCollectionKeys,
  planDicomCollections,
  type DicomCollection,
  type InstanceFacts,
} from './planDicomCollections';
import { assignIds, type CommittedCollection } from './assignCollectionIds';
import { seriesKeyOf } from './instanceFacts';
import { readDatasetDetails } from './datasetDetails';
import { groupBy } from './groupBy';
import { instanceKey } from './instanceKey';
import type { Reconstruction } from './reconstructVolume';

export type InstanceCollectionUpdate = {
  id: string;
  collection: DicomCollection;
  /** Registered instances in the collection's order, aligned with collection.members. */
  members: Instance[];
  /** Same members and geometry as last committed under this ID, so its volume stands. */
  unchanged: boolean;
};

// An instance with no SOP Instance UID is identified by its object, so two of
// them never merge while re-registering one does not duplicate it.
export type InstanceKey = string | Instance;

type Registered = {
  key: InstanceKey;
  instance: Instance;
  facts: InstanceFacts;
};

type Committed = {
  members: readonly InstanceKey[];
  // As last planned: a collection kept apart stands on it, and siblings can
  // change its label or warnings without moving a member.
  collection: DicomCollection;
};

type SeriesState = {
  instances: ReadonlyMap<InstanceKey, Registered>;
  committed: ReadonlyMap<string, Committed>;
};

/** Every instance seen so far and the collections last planned, per series. */
export type RegistryState = ReadonlyMap<string, SeriesState>;

export const emptyRegistry: RegistryState = new Map();

/** A series' collection ids in listing order, which kept collections lead in the committed order. */
export const collectionOrder = (state: RegistryState, seriesKey: string) =>
  [...(state.get(seriesKey)?.committed ?? [])]
    .sort(([, left], [, right]) =>
      compareCollectionKeys(left.collection.key, right.collection.key)
    )
    .map(([id]) => id);

const emptySeries: SeriesState = { instances: new Map(), committed: new Map() };

// The registry holds one copy per SOP Instance UID.
export const instanceIdentity = (instance: Instance) =>
  getDatasetText(instance.dataset, Tags.SOPInstanceUID) || instance;

// A facts object of its own: the planner's members are matched back by identity.
const registeredOf = (instance: Instance) => ({
  key: instanceIdentity(instance),
  instance,
  facts: { ...readDatasetDetails(instance.dataset).facts },
});

const claimable = ({ instances, committed }: SeriesState) =>
  [...committed].map(
    ([id, { members }]): CommittedCollection => ({
      id,
      memberKeys: members.map((key) => instanceKey(instances.get(key)!.facts)),
    })
  );

const sameList = <T>(
  a: readonly T[] | undefined,
  b: readonly T[] | undefined
) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.length === b.length &&
    a.every((value, index) => value === b[index]));

const reasonOf = (reconstruction: Reconstruction) =>
  reconstruction.kind === 'irregular' ? reconstruction.reason : undefined;

const sameReconstruction = (a: Reconstruction, b: Reconstruction) =>
  a.kind === b.kind &&
  reasonOf(a) === reasonOf(b) &&
  a.sliceSpacing === b.sliceSpacing;

const sameVolume = (before: Committed, after: Committed) =>
  sameList(before.members, after.members) &&
  sameList(before.collection.orientation, after.collection.orientation) &&
  sameReconstruction(
    before.collection.reconstruction,
    after.collection.reconstruction
  );

const sameDescription = (before: Committed | undefined, after: Committed) =>
  !before ||
  (before.collection.label === after.collection.label &&
    sameList(before.collection.warnings, after.collection.warnings));

// The first registration of an instance keeps its facts. The batch's first
// identical copy becomes its source, so a slice that failed can be read
// again, unless the instance's slices loaded and stay with their copy.
function mergeBatch(
  series: SeriesState,
  batch: Registered[],
  staying: ReadonlySet<InstanceKey>
) {
  const instances = new Map(series.instances);
  const conflicting = new Set<string>();
  batch.forEach((entry) => {
    const existing = instances.get(entry.key);
    if (!existing) instances.set(entry.key, entry);
    else if (
      typeof entry.key === 'string' &&
      JSON.stringify(existing.facts) !== JSON.stringify(entry.facts)
    )
      conflicting.add(entry.key);
    else if (
      existing === series.instances.get(entry.key) &&
      !staying.has(entry.key)
    )
      instances.set(entry.key, { ...existing, instance: entry.instance });
  });
  return { instances, conflicting };
}

const SEPARATED =
  'holds slices that later files of its series separate. Remove every ' +
  'volume of the series and import its files together to regroup them.';

// Kept on the collection, so the user is told once.
const withSeparated = (collection: DicomCollection) =>
  collection.warnings.includes(SEPARATED)
    ? collection
    : { ...collection, warnings: [...collection.warnings, SEPARATED] };

// A loaded volume holds annotations bound to its grid, so a later plan that
// would merge it with another part or split it keeps it as it is. A volume a
// restored session saved is kept apart the same way, as it was saved.
function planKeepingApart(
  series: SeriesState,
  seriesKey: string,
  registered: Registered[],
  savedVolumeOf: ReadonlyMap<InstanceKey, number>
) {
  const collectionsOf = (entries: Registered[]) =>
    planDicomCollections({
      seriesKey,
      instances: entries.map((entry) => entry.facts),
    });
  const assign = (collections: DicomCollection[]) =>
    assignIds(collections, claimable(series));
  const committedIdOf = new Map(
    [...series.committed].flatMap(([id, { collection }]) =>
      collection.members.map((facts) => [facts, id] as const)
    )
  );
  // A committed collection a saved volume wholly holds grows into it; one it
  // holds only part of would bind the saved state to another grid.
  const savedAs = new Map(
    [...series.committed].flatMap(([id, { members }]) => {
      const parts = new Set(members.map((key) => savedVolumeOf.get(key)));
      const [part] = parts;
      return parts.size === 1 && part !== undefined
        ? [[part, id] as const]
        : [];
    })
  );
  const savedIds = new Set(savedAs.values());
  const savedPartOf = (key: InstanceKey) => {
    const part = savedVolumeOf.get(key);
    return part === undefined ? undefined : (savedAs.get(part) ?? part);
  };
  const partOf = new Map(
    registered.map((entry) => [
      entry.facts,
      committedIdOf.get(entry.facts) ?? savedPartOf(entry.key),
    ])
  );
  type Part = NonNullable<ReturnType<typeof partOf.get>>;
  const partsIn = ({ members }: DicomCollection) =>
    new Set(
      members
        .map((facts) => partOf.get(facts))
        .filter((part) => part !== undefined)
    );
  const mergedParts = (collections: DicomCollection[]) =>
    collections.flatMap((collection) => {
      const parts = partsIn(collection);
      return parts.size > 1 ? [...parts] : [];
    });
  const splitParts = (collections: DicomCollection[]) => {
    const seen = collections.flatMap((collection) => [...partsIn(collection)]);
    return seen.filter((part, index) => seen.indexOf(part) !== index);
  };
  const planApart = (apart: ReadonlySet<Part>, split: ReadonlySet<Part>) => {
    const kept = [...series.committed].filter(([id]) => apart.has(id));
    const keptFacts = new Set(
      kept.flatMap(([, { collection }]) => collection.members)
    );
    const isApart = (entry: Registered) => {
      const part = partOf.get(entry.facts);
      return part !== undefined && apart.has(part);
    };
    const rest = registered.filter((entry) => !keptFacts.has(entry.facts));
    const saved = groupBy(rest.filter(isApart), (entry) =>
      partOf.get(entry.facts)
    );
    return [
      ...kept.map(([id, { collection }]) => ({
        ...(split.has(id) && !savedIds.has(id)
          ? withSeparated(collection)
          : collection),
        id,
      })),
      ...assign([
        ...[...saved.values()].flatMap(collectionsOf),
        ...collectionsOf(rest.filter((entry) => !isApart(entry))),
      ]),
    ];
  };
  // Kept collections lead the committed order, so they are taken out first.
  const order: Part[] = [...series.committed.keys()];
  const rank = (part: Part) =>
    order.includes(part) ? order.indexOf(part) : order.length;
  // Taking parts out can let the remaining ones meet, so repeat. Split parts
  // go one per pass before merged ones, so what was planned beside a kept
  // collection plans the same way again and stays free to grow.
  const plan = (
    apart: ReadonlySet<Part>,
    split: ReadonlySet<Part>
  ): ReturnType<typeof planApart> => {
    const planned = planApart(apart, split);
    const fresh = (parts: Part[]) => parts.filter((part) => !apart.has(part));
    const [first] = fresh(splitParts(planned)).sort(
      (a, b) => rank(a) - rank(b)
    );
    if (first !== undefined)
      return plan(new Set([...apart, first]), new Set([...split, first]));
    const merged = fresh(mergedParts(planned));
    return merged.length === 0
      ? planned
      : plan(new Set([...apart, ...merged]), split);
  };
  return plan(new Set(), new Set());
}

function planSeries(
  series: SeriesState,
  seriesKey: string,
  batch: Registered[],
  {
    savedVolumeOf,
    staying,
  }: Readonly<{
    savedVolumeOf: ReadonlyMap<InstanceKey, number>;
    staying: ReadonlySet<InstanceKey>;
  }>
) {
  const { instances, conflicting } = mergeBatch(series, batch, staying);
  const registered = [...instances.values()];
  const assigned = planKeepingApart(
    series,
    seriesKey,
    registered,
    savedVolumeOf
  );
  const entryOf = new Map(registered.map((entry) => [entry.facts, entry]));
  const supplied = new Set(batch.map((entry) => entry.key));

  const planned = assigned.map(({ id, ...collection }) => {
    const entries = collection.members.map((facts) => entryOf.get(facts)!);
    const previous = series.committed.get(id);
    const committed: Committed = {
      members: entries.map((entry) => entry.key),
      collection,
    };
    const unchanged = !!previous && sameVolume(previous, committed);
    const update: InstanceCollectionUpdate = {
      id,
      collection,
      members: entries.map((entry) => entry.instance),
      unchanged,
    };
    // A replan can relabel a collection the batch brought nothing.
    const changed =
      !unchanged ||
      !sameDescription(previous, committed) ||
      committed.members.some((key) => supplied.has(key));
    return { committed, update, changed };
  });

  return {
    series: {
      instances,
      committed: new Map(
        planned.map(({ update, committed }) => [update.id, committed])
      ),
    },
    updates: planned
      .filter(({ changed }) => changed)
      .map(({ update }) => update),
    conflictingInstanceUids: [...conflicting],
  };
}

/**
 * Registers a batch and replans every series it touches. Pure: the caller
 * keeps the returned state, so abandoning an import is not assigning it.
 * `savedVolumes` holds the members of each volume a restored session saved;
 * `staying` the identities whose registered copy loaded and is kept.
 */
export function registerInstances(
  state: RegistryState,
  batch: readonly Instance[],
  savedVolumes: readonly (readonly Instance[])[] = [],
  staying: ReadonlySet<InstanceKey> = new Set()
) {
  const bySeries = groupBy([...batch], (instance) =>
    seriesKeyOf(instance.dataset)
  );
  const savedVolumeOf = new Map(
    savedVolumes.flatMap((members, index) =>
      members.map((member) => [instanceIdentity(member), index] as const)
    )
  );
  const results = [...bySeries].map(([seriesKey, instances]) => ({
    seriesKey,
    ...planSeries(
      state.get(seriesKey) ?? emptySeries,
      seriesKey,
      instances.map(registeredOf),
      { savedVolumeOf, staying }
    ),
  }));
  const next = new Map(state);
  results.forEach(({ seriesKey, series }) => next.set(seriesKey, series));
  return {
    state: next as RegistryState,
    updates: results.flatMap((result) => result.updates),
    /** Different header facts under a registered SOP Instance UID; the first copy is kept. */
    conflictingInstanceUids: results.flatMap(
      (result) => result.conflictingInstanceUids
    ),
  };
}

function forgetFromSeries(series: SeriesState, collectionId: string) {
  const forgotten = series.committed.get(collectionId);
  if (!forgotten) return series;
  const instances = new Map(series.instances);
  forgotten.members.forEach((key) => instances.delete(key));
  const committed = new Map(series.committed);
  committed.delete(collectionId);
  return { instances, committed };
}

/** Drops a collection and the instances it held, so a re-import plans them afresh. */
export function forgetCollection(state: RegistryState, collectionId: string) {
  const owner = [...state].find(([, series]) =>
    series.committed.has(collectionId)
  );
  if (!owner) return state;
  const [seriesKey, series] = owner;
  const next = new Map(state);
  const remaining = forgetFromSeries(series, collectionId);
  if (remaining.instances.size === 0) next.delete(seriesKey);
  else next.set(seriesKey, remaining);
  return next;
}
