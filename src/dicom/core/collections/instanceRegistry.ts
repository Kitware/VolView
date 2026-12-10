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
import { readInstanceFacts, seriesKeyOf } from './instanceFacts';
import { groupBy } from './groupBy';
import type { Reconstruction } from './reconstructVolume';

export type InstanceCollectionUpdate = {
  id: string;
  collection: DicomCollection;
  /** Registered instances in the collection's order, aligned with collection.members. */
  members: Instance[];
  /** Same members and geometry as last committed under this ID, so its volume stands. */
  unchanged: boolean;
  /** A member's registered copy was replaced by the batch's, so its slices read anew. */
  resupplied: boolean;
  /**
   * The batch's copies this collection took, in member order: new members,
   * copies swapped in, and identical copies of members that stay with their
   * loaded copy. A copy the registry kept out is not among them.
   */
  supplied: Instance[];
};

// An instance with neither a SOP Instance UID nor a key is identified by its
// object, so two of them never merge while re-registering one does not
// duplicate it.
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

/**
 * The registry holds one copy per identity: the SOP Instance UID, else the
 * key the instance's reader gave it, else the instance itself. The prefixes
 * keep a key from ever reading as a UID.
 */
export const instanceIdentity = (instance: Instance): InstanceKey => {
  const uid = getDatasetText(instance.dataset, Tags.SOPInstanceUID);
  if (uid) return `uid:${uid}`;
  return instance.key !== undefined ? `key:${instance.key}` : instance;
};

// A facts object of its own: the planner's members are matched back by identity.
const registeredOf = (instance: Instance) => ({
  key: instanceIdentity(instance),
  instance,
  facts: { ...readInstanceFacts(instance.dataset) },
});

const claimable = ({ committed }: SeriesState) =>
  [...committed].map(
    ([id, { collection }]): CommittedCollection => ({
      id,
      members: collection.members,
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
// again, unless the instance stays with its copy: its slices loaded, or a
// running load is reading them. Either way that copy is the one the batch
// supplied.
function mergeBatch(
  series: SeriesState,
  batch: Registered[],
  staying: ReadonlySet<InstanceKey>
) {
  const instances = new Map(series.instances);
  const conflicting: Instance[] = [];
  const swapped = new Set<InstanceKey>();
  const supplied = new Map<InstanceKey, Instance>();
  batch.forEach((entry) => {
    const existing = instances.get(entry.key);
    if (
      existing &&
      typeof entry.key === 'string' &&
      JSON.stringify(existing.facts) !== JSON.stringify(entry.facts)
    ) {
      conflicting.push(entry.instance);
      return;
    }
    if (!supplied.has(entry.key)) supplied.set(entry.key, entry.instance);
    if (!existing) instances.set(entry.key, entry);
    else if (
      existing === series.instances.get(entry.key) &&
      !staying.has(entry.key)
    ) {
      instances.set(entry.key, { ...existing, instance: entry.instance });
      if (entry.instance !== existing.instance) swapped.add(entry.key);
    }
  });
  return { instances, conflicting, swapped, supplied };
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

export type SeriesRegistration = Readonly<{
  /** Identity to the index of the saved volume holding it, from savedVolumeIndex. */
  savedVolumeOf: ReadonlyMap<InstanceKey, number>;
  /** Identities whose registered copy is kept: it loaded, or is loading. */
  staying: ReadonlySet<InstanceKey>;
}>;

/**
 * Indices of the saved volumes whose members all landed in one collection
 * that also holds other members. A later import never splits a loaded
 * volume, and saved state placed on a grid that starts elsewhere lands on
 * other slices.
 */
function enclosedSavedIndices(
  collections: readonly Committed[],
  savedVolumeOf: ReadonlyMap<InstanceKey, number>
) {
  const holders = new Map<number, Committed[]>();
  collections.forEach((collection) =>
    new Set(collection.members.map((key) => savedVolumeOf.get(key))).forEach(
      (index) => {
        if (index !== undefined)
          holders.set(index, [...(holders.get(index) ?? []), collection]);
      }
    )
  );
  return [...holders]
    .filter(
      ([index, [holder, ...others]]) =>
        others.length === 0 &&
        holder.members.some((key) => savedVolumeOf.get(key) !== index)
    )
    .map(([index]) => index)
    .sort((a, b) => a - b);
}

function planSeries(
  series: SeriesState,
  seriesKey: string,
  batch: Registered[],
  { savedVolumeOf, staying }: SeriesRegistration
) {
  const { instances, conflicting, swapped, supplied } = mergeBatch(
    series,
    batch,
    staying
  );
  const registered = [...instances.values()];
  const assigned = planKeepingApart(
    series,
    seriesKey,
    registered,
    savedVolumeOf
  );
  const entryOf = new Map(registered.map((entry) => [entry.facts, entry]));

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
      resupplied: committed.members.some((key) => swapped.has(key)),
      supplied: committed.members.flatMap((key) => supplied.get(key) ?? []),
    };
    // A replan can relabel a collection the batch brought nothing.
    const changed =
      !unchanged ||
      !sameDescription(previous, committed) ||
      update.supplied.length > 0;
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
    /**
     * The batch's copies whose header facts differ from the copy registered
     * under their identity, which is kept.
     */
    conflicting,
    /**
     * Indices into the registration's saved volumes: those whose members all
     * landed in one collection of the series that also holds other members.
     */
    enclosedSavedVolumes: enclosedSavedIndices(
      planned.map(({ committed }) => committed),
      savedVolumeOf
    ),
  };
}

/** Each saved volume's index by member identity, for SeriesRegistration. */
export const savedVolumeIndex = (
  savedVolumes: readonly (readonly Instance[])[]
) =>
  new Map(
    savedVolumes.flatMap((members, index) =>
      members.map((member) => [instanceIdentity(member), index] as const)
    )
  );

/**
 * Registers one series' batch and replans the series. Pure: the caller keeps
 * the returned state, so abandoning an import is not assigning it.
 */
export function registerSeries(
  state: RegistryState,
  seriesKey: string,
  batch: readonly Instance[],
  registration: SeriesRegistration
) {
  const { series, ...planned } = planSeries(
    state.get(seriesKey) ?? emptySeries,
    seriesKey,
    batch.map(registeredOf),
    registration
  );
  const next = new Map(state);
  next.set(seriesKey, series);
  return { state: next as RegistryState, ...planned };
}

/** A batch split by series, in input order, for registerSeries. */
export const seriesBatches = (batch: readonly Instance[]) =>
  groupBy(batch, (instance) => seriesKeyOf(instance.dataset));

/** Drops a collection and the instances it held, so a re-import plans them afresh. */
export function forgetCollection(state: RegistryState, collectionId: string) {
  const owner = [...state].find(([, series]) =>
    series.committed.has(collectionId)
  );
  if (!owner) return state;
  const [seriesKey, series] = owner;
  const next = new Map(state);
  const instances = new Map(series.instances);
  series.committed
    .get(collectionId)!
    .members.forEach((key) => instances.delete(key));
  const committed = new Map(series.committed);
  committed.delete(collectionId);
  if (instances.size === 0) next.delete(seriesKey);
  else next.set(seriesKey, { instances, committed });
  return next;
}
