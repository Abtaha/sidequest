import { createHash } from "node:crypto";
import { activityHash, validatePlan, type Participant } from "./constraints";
import { DomainError, type Constraints, type Outing, type Plan } from "./types";

const tags: Record<Outing["kind"], string[]> = {
  WALK: ["outdoor", "walking", "nature"],
  PICNIC: ["outdoor", "picnic", "food"],
  CASUAL_GAMES: ["games", "social"],
  STUDY: ["study", "quiet"],
  MEETUP: ["social"],
};

export function outingActivity(
  conversationId: string,
  outing: Outing,
  start: string,
) {
  if (
    outing.reference &&
    seoulDate(Date.parse(start)) !== outing.reference.date
  )
    throw new DomainError(
      "BAD_REQUEST",
      "The meetup must be on the related event’s local date",
    );
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        conversationId,
        outing.title.toLowerCase(),
        outing.location.toLowerCase(),
        outing.kind,
        outing.reference?.url,
      ]),
    )
    .digest("hex");
  const date = new Date(start);
  return {
    id: `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`,
    ...outing,
    category: outing.kind,
    description: outing.reference
      ? JSON.stringify([
          outing.reference.title,
          outing.reference.url,
          outing.reference.date,
        ])
      : "Self-organized by this group. Confirm access to the meeting point before going.",
    start: date,
    end: new Date(+date + outing.durationMinutes * 60_000),
    cost: 0,
    capacity: 5,
    tags: tags[outing.kind],
    synthetic: false,
  };
}

export function seoulDate(time: number) {
  return new Date(time + 9 * 60 * 60_000).toISOString().slice(0, 10);
}

export function organize(
  conversationId: string,
  outing: Outing,
  start: string,
  participants: Participant[],
  constraints: Constraints,
): Plan {
  const activity = outingActivity(conversationId, outing, start);
  const plan = {
    activityId: activity.id,
    catalogHash: activityHash(activity),
    start: activity.start.toISOString(),
    end: activity.end.toISOString(),
    participantIds: participants.map((p) => p.userId),
    outing,
  };
  validatePlan(plan, activity, participants, constraints);
  return plan;
}

export function sharedWindows(
  participants: Participant[],
  constraints: Constraints,
) {
  if (participants.some((p) => p.unresolvedConstraints)) return [];
  const groups = participants.flatMap((p) => [
    p.windows,
    ...[p.constraints, p.session, ...(p.memoryConstraints ?? [])].flatMap(
      (c) => (c.windows ? [c.windows] : []),
    ),
  ]);
  if (constraints.windows) groups.push(constraints.windows);
  let result = [{ start: Date.now(), end: 8.64e15 }];
  for (const windows of groups) {
    const intersection = result
      .flatMap((previous) =>
        windows.flatMap((window) => {
          const start = Math.max(previous.start, Date.parse(window.start));
          const end = Math.min(previous.end, Date.parse(window.end));
          return end - start >= 15 * 60_000 ? [{ start, end }] : [];
        }),
      )
      .sort((a, b) => a.start - b.start || b.end - a.end);
    let furthestEnd = -Infinity;
    result = intersection.filter(({ end }) => {
      if (end <= furthestEnd) return false;
      furthestEnd = end;
      return true;
    });
    if (!result.length) break;
  }
  return result.map(({ start, end }) => ({
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
  }));
}

export function canOrganize(
  participants: Participant[],
  constraints: Constraints,
) {
  const windows = sharedWindows(participants, constraints);
  const size = participants.length;
  return (
    windows.length > 0 &&
    [
      constraints,
      ...participants.flatMap((p) => [
        p.constraints,
        p.session,
        ...(p.memoryConstraints ?? []),
      ]),
    ].every((c) => size >= (c.minGroup ?? 2) && size <= (c.maxGroup ?? 5))
  );
}

export function specificTimeChange(
  instruction: string,
  previousStart?: string,
) {
  if (
    !previousStart ||
    !/^\s*(?:(?:(?:can|could|should) we|let['’]s|please)\s+)?(?:move\b|reschedule\b|(?:do|meet|make it)\s+(?:at|to)\b|(?:at\s+)?\d)/iu.test(
      instruction,
    ) ||
    // Multiple choices or conditions need the full instruction reviewed.
    /[,;]|\b(?:and|or|either|if|unless|maybe|perhaps)\b/iu.test(instruction) ||
    /\b(?:tomorrow|next|today|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b|\d{4}-\d{2}-\d{2}/iu.test(
      instruction,
    )
  )
    return;
  const clock =
    /(?:\b(?:to|at)\s+|^\s*)(\d{1,2})(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?\s*(?:kst\s*)?(?:instead\s*)?[.!?]*\s*$/iu.exec(
      instruction,
    );
  if (!clock || (!clock[2] && !clock[3])) return;
  let hour = Number(clock[1]);
  if (clock[3]) {
    if (hour < 1 || hour > 12) return;
    hour = (hour % 12) + (clock[3].toLowerCase().startsWith("p") ? 12 : 0);
  }
  if (hour > 23) return;
  const koreaOffset = 9 * 60 * 60_000;
  const local = new Date(Date.parse(previousStart) + koreaOffset);
  local.setUTCHours(hour, Number(clock[2] ?? 0), 0, 0);
  return new Date(+local - koreaOffset).toISOString();
}
