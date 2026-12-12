import type { SimcUpdateStatus, SimcUpdateTarget } from "@simbot/shared";
import { BUILD_TAG, type SimcSource } from "./source";

/** A build tag's commit time, `YYYY-MM-DD-HHMMSS` in UTC: sorts as a string. */
const tagTime = (tag: string) => BUILD_TAG.exec(tag)?.[1] ?? null;

/** Sort order for SimC Builds, newest first: by the commit time in the tag, then by the tag itself. */
export function newestFirst(a: { tag: string }, b: { tag: string }): number {
  const x = tagTime(a.tag) ?? "";
  const y = tagTime(b.tag) ?? "";
  if (x !== y) return x < y ? 1 : -1;
  return a.tag < b.tag ? 1 : a.tag > b.tag ? -1 : 0;
}

/** Whether `candidate` was committed after `current`. */
function isNewer(candidate: string, current: string): boolean {
  const a = tagTime(candidate);
  const b = tagTime(current);
  return candidate !== current && !!a && !!b && a > b;
}

/** The newest of the branch head and the Seed SimC Build, or null when neither is newer than `current`. */
function newestOffer(
  current: string,
  head: string,
  seedTag: string | null,
): SimcUpdateTarget | null {
  // A tie goes to the branch head: it is the one with the most fixes.
  if (isNewer(head, current) && !(seedTag && isNewer(seedTag, head))) {
    return { source: "nightly", tag: head };
  }
  return seedTag && isNewer(seedTag, current) ? { source: "seed", tag: seedTag } : null;
}

/**
 * Runs one SimC Update check against the local SimC clone: fetch, then the commits after
 * `gitRevision`. Throws if either fails (the caller records the failure), so a half-answered
 * check never lands in the store.
 */
export async function runUpdateCheck(opts: {
  source: SimcSource;
  currentTag: string;
  gitRevision: string;
  seedTag: string | null;
  now: Date;
}): Promise<SimcUpdateStatus> {
  const head = await opts.source.latest();
  const compare = await opts.source.compare(opts.gitRevision);
  const target = newestOffer(opts.currentTag, head.tag, opts.seedTag);
  return {
    state: target ? "installable" : compare.aheadBy > 0 ? "commits_ahead" : "up_to_date",
    checkedAt: opts.now.toISOString(),
    error: null,
    currentTag: opts.currentTag,
    branch: compare.branch,
    aheadBy: compare.aheadBy,
    commits: compare.commits,
    compareUrl: compare.compareUrl,
    target,
  };
}
