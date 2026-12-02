import { gte, lte, and, eq, inArray, or, gt, isNull, desc } from "drizzle-orm";
import { activities, userMemories } from "../db/schema";
import { type Store } from "./storage";
import { validatePlan, activityHash, type Participant } from "./constraints";
import { DomainError, type Constraints, type Outing, type Plan } from "./types";
import { type Model } from "./model";
import { z } from "zod";
import { interestTerms } from "./discovery";
import { activityLabels } from "./activity-labels";
import {
  organize,
  outingActivity,
  seoulDate,
  sharedWindows,
  specificTimeChange,
} from "./outing";
import {
  eventTopics,
  type EventLead,
  type NearbyLookup,
} from "./nearby-events";

type OptionSelection = {
  query?: string;
  acceptPlan?: (plan: Plan) => boolean;
  exactStart?: string;
};
const meetupDurationMinutes = 30;

function meetupStart(windows: ReturnType<typeof sharedWindows>, date: string) {
  const dayStart = Date.parse(`${date}T00:00:00+09:00`);
  const dayEnd = dayStart + 86_400_000;
  const lateAfternoon = dayStart + 17 * 3_600_000;
  const duration = meetupDurationMinutes * 60_000;
  for (const window of windows) {
    const start = Math.max(dayStart, Date.parse(window.start));
    const end = Math.min(dayEnd, Date.parse(window.end));
    if (end - start >= duration)
      return new Date(
        Math.max(start, Math.min(lateAfternoon, end - duration)),
      ).toISOString();
  }
}
export function canMoveOutsideCatalog(activity: {
  cost: number;
  category: string;
  tags: string[];
  title: string;
}) {
  return (
    activity.cost === 0 &&
    activity.category === "OUTDOOR" &&
    activity.tags.includes("walking") &&
    /\bwalk$/iu.test(activity.title)
  );
}

export class EventAgent {
  constructor(
    private store: Store,
    private model: Model,
  ) {}
  async activityFor(conversationId: string, plan: Plan) {
    if (plan.outing) {
      const activity = outingActivity(conversationId, plan.outing, plan.start);
      if (activity.end.toISOString() !== plan.end)
        throw new DomainError(
          "BAD_REQUEST",
          "Outing end does not match its duration",
        );
      return activity;
    }
    return (
      await this.store
        .select()
        .from(activities)
        .where(eq(activities.id, plan.activityId))
    )[0];
  }

  createOuting(
    conversationId: string,
    outing: Outing,
    start: string,
    participants: Participant[],
    constraints: Constraints,
  ) {
    return organize(conversationId, outing, start, participants, constraints);
  }

  suggestCasualOuting(
    conversationId: string,
    intent: string,
    participants: Participant[],
    constraints: Constraints,
  ) {
    if (
      /\b(?:indoors?|inside|book|reserve|reservation|tickets?)\b/iu.test(intent)
    )
      return;
    const games = /\b(?:board|card) games?\b/iu.test(intent);
    if (
      !games &&
      !/\b(?:hang ?out|something fun|(?:a|for a) walk|go walking)\b/iu.test(
        intent,
      )
    )
      return;
    if (
      [
        constraints,
        ...participants.flatMap(
          ({ constraints, session, memoryConstraints = [] }) => [
            constraints,
            session,
            ...memoryConstraints,
          ],
        ),
      ].some((rule) =>
        rule.excludedTags?.some((tag) => /^outdoors?$/iu.test(tag)),
      )
    )
      return;

    const durationMinutes = 30;
    const minute = 60_000;
    const earliest =
      Math.ceil((Date.now() + 15 * minute) / (15 * minute)) * 15 * minute;
    for (const window of sharedWindows(participants, constraints)) {
      const day = seoulDate(Math.max(earliest, Date.parse(window.start)));
      const start = Math.max(
        earliest,
        Date.parse(window.start),
        Date.parse(`${day}T09:00:00+09:00`),
      );
      const end = Math.min(
        Date.parse(window.end),
        Date.parse(`${day}T18:00:00+09:00`),
      );
      if (end - start < durationMinutes * minute) continue;
      try {
        // Public plaza. This is an outing the group can organize, with no venue reservation.
        return this.createOuting(
          conversationId,
          {
            title: games
              ? "Bring-your-own board games at EXPO Plaza"
              : "A walk around Daejeon EXPO Plaza",
            location: "Daejeon EXPO Plaza, 169 Dunsan-daero",
            kind: games ? "CASUAL_GAMES" : "WALK",
            durationMinutes,
          },
          new Date(start).toISOString(),
          participants,
          constraints,
        );
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
      }
    }
  }

  createListingMeetup(
    conversationId: string,
    listing: EventLead,
    participants: Participant[],
    constraints: Constraints,
  ) {
    const start = meetupStart(
      sharedWindows(participants, constraints),
      listing.date,
    );
    if (!start)
      throw new DomainError(
        "BAD_REQUEST",
        "There is no shared time on the listing's local date",
      );
    return this.createOuting(
      conversationId,
      {
        title: `Meet near ${listing.title}`.slice(0, 100).trim(),
        location: `${listing.venue} entrance, Daejeon`.slice(0, 160).trim(),
        kind: "MEETUP",
        durationMinutes: meetupDurationMinutes,
        reference: {
          title: listing.title,
          url: listing.url,
          date: listing.date,
        },
      },
      start,
      participants,
      constraints,
    );
  }

  async moveOuting(
    conversationId: string,
    previous: Plan,
    start: string,
    participants: Participant[],
    constraints: Constraints,
  ) {
    if (previous.outing)
      return this.createOuting(
        conversationId,
        previous.outing,
        start,
        participants,
        constraints,
      );

    const activity = await this.activityFor(conversationId, previous);
    if (!activity) throw new DomainError("BAD_REQUEST", "Activity unavailable");
    const durationMinutes =
      (Date.parse(previous.end) - Date.parse(previous.start)) / 60_000;
    const end = new Date(
      Date.parse(start) + durationMinutes * 60_000,
    ).toISOString();
    if (
      Date.parse(start) >= +activity.start &&
      Date.parse(end) <= +activity.end
    ) {
      const plan = {
        ...previous,
        start,
        end,
        catalogHash: activityHash(activity),
        participantIds: participants.map((p) => p.userId),
      };
      validatePlan(plan, activity, participants, constraints);
      return plan;
    }
    // A park walk can be organized separately. Other catalog entries retain organizer hours.
    if (!canMoveOutsideCatalog(activity))
      throw new DomainError(
        "BAD_REQUEST",
        "The organizer’s event cannot be moved outside its listed hours",
      );
    return this.createOuting(
      conversationId,
      {
        ...activityLabels(activity),
        kind: "WALK",
        durationMinutes,
      },
      start,
      participants,
      constraints,
    );
  }
  async options(
    participants: Participant[],
    constraints: Constraints = {},
    includeLaterSlots = false,
    activityId?: string,
    selection: OptionSelection = {},
  ) {
    return this.optionsFor(
      await this.catalog(constraints, activityId),
      participants,
      constraints,
      includeLaterSlots,
      selection,
    );
  }
  async catalog(constraints: Constraints, activityId?: string) {
    return this.store
      .select()
      .from(activities)
      .where(
        and(
          gte(activities.end, new Date()),
          lte(activities.cost, constraints.maxCost ?? 2_000_000),
          activityId ? eq(activities.id, activityId) : undefined,
        ),
      )
      .orderBy(activities.start)
      .limit(100);
  }
  async requestedCatalogSlot(
    intent: string,
    participants: Participant[],
    constraints: Constraints,
  ) {
    const request =
      /^(?:please\s+)?(?:(?:propose|plan|choose)\s+)?(?:the\s+)?(?:catalog\s+)?(.+?)\s+at\s+(\d{1,2}(?::[0-5]\d)?\s*(?:[ap]\.?m\.?)?\s*(?:kst)?)(?:\s+for\s+(?:one|1)\s+hour)?[.!?]*$/iu.exec(
        intent.trim(),
      );
    if (!request?.[1] || !request[2]) return;
    const title = request[1].toLowerCase();
    const clock = `at ${request[2].trim()}`;
    const rows = (await this.catalog(constraints)).filter(
      (activity) => activityLabels(activity).title.toLowerCase() === title,
    );
    if (!rows.length) return;
    for (const activity of rows) {
      const exactStart = specificTimeChange(
        clock,
        activity.start.toISOString(),
      );
      if (!exactStart) return;
      const [slot] = this.optionsFor(
        [activity],
        participants,
        constraints,
        false,
        {
          exactStart,
        },
      );
      if (
        slot &&
        (!/\bfor\s+(?:one|1)\s+hour\b/iu.test(intent) ||
          Date.parse(slot.plan.end) - Date.parse(slot.plan.start) === 3_600_000)
      )
        return { slot };
    }
    return { slot: null };
  }
  optionsFor(
    rows: (typeof activities.$inferSelect)[],
    participants: Participant[],
    constraints: Constraints,
    includeLaterSlots = false,
    selection: OptionSelection = {},
  ) {
    const options: { activity: typeof activities.$inferSelect; plan: Plan }[] =
      [];
    const later: typeof options = [];
    const requested = interestTerms(selection.query ?? "");
    const ranked = requested.size
      ? rows
          .map((activity) => {
            const terms = interestTerms(
              [activity.title, activity.category, ...activity.tags].join(" "),
            );
            const score = [...requested].filter((term) =>
              terms.has(term),
            ).length;
            return { activity, score };
          })
          .sort((a, b) => b.score - a.score)
          .map(({ activity }) => activity)
      : rows;
    for (const activity of ranked) {
      // Enumerate starts at availability boundaries and explicit session windows.
      const windows = [
        ...participants.flatMap((p) => [
          ...p.windows,
          ...(p.session.windows ?? []),
          ...(p.constraints.windows ?? []),
          ...(p.memoryConstraints ?? []).flatMap((c) => c.windows ?? []),
        ]),
        ...(constraints.windows ?? []),
      ];
      // "movies" marks a cinema outing in the catalog, with a film selected later.
      // The short-film fixtures and group meetups have their own shorter slots.
      const duration = (activity.tags.includes("movies") ? 120 : 60) * 60_000;
      const starts = [
        +activity.start,
        ...windows.map((w) => +new Date(w.start)),
      ];
      if (includeLaterSlots) {
        starts.push(
          ...[+activity.end, ...windows.map((w) => +new Date(w.end))]
            .map((end) => Math.min(end, +activity.end) - duration)
            .sort((a, b) => b - a),
        );
      }
      let firstSlot: Plan | undefined;
      const choices = selection.exactStart
        ? [Date.parse(selection.exactStart)]
        : [...new Set(starts.map((start) => Math.max(start, +activity.start)))];
      for (const start of choices) {
        const actualStart = new Date(start);
        const plan: Plan = {
          activityId: activity.id,
          catalogHash: activityHash(activity),
          start: actualStart.toISOString(),
          end: new Date(start + duration).toISOString(),
          participantIds: participants.map((p) => p.userId),
        };
        try {
          validatePlan(plan, activity, participants, constraints);
          if (selection.acceptPlan && !selection.acceptPlan(plan)) continue;
          if (firstSlot) {
            later.push({ activity, plan });
            break;
          }
          options.push({ activity, plan });
          if (!includeLaterSlots) break;
          firstSlot = plan;
        } catch {
          /* This catalog entry is not feasible. */
        }
      }
      if (options.length >= 8) break;
    }
    return [...options, ...later].slice(0, 8);
  }
  async groupTopics(participants: Participant[], query: string) {
    const memories = await this.store
      .select({ userId: userMemories.userId, content: userMemories.content })
      .from(userMemories)
      .where(
        and(
          inArray(
            userMemories.userId,
            participants.map((p) => p.userId),
          ),
          inArray(userMemories.category, ["INTEREST", "PREFERENCE"]),
          inArray(userMemories.scope, ["PERSISTENT", "TEMPORARY"]),
          eq(userMemories.status, "ACTIVE"),
          or(
            isNull(userMemories.expiresAt),
            gt(userMemories.expiresAt, new Date()),
          ),
        ),
      )
      .orderBy(desc(userMemories.updatedAt));
    const interests = new Map(
      participants.map((p) => [
        p.userId,
        memories
          .filter((m) => m.userId === p.userId)
          .slice(0, 12)
          .map((m) => m.content),
      ]),
    );
    return eventTopics(interests, query);
  }
  async consult(
    participants: Participant[],
    constraints: Constraints,
    query: string,
    nearby?: NearbyLookup,
    groupIntent = "",
  ) {
    if (nearby) {
      const topics = await this.groupTopics(
        participants,
        `${groupIntent} ${query}`,
      );
      const windows = sharedWindows(participants, constraints);
      const first = windows[0]?.start;
      const dates = first
        ? [
            seoulDate(Date.parse(first)),
            seoulDate(
              Math.min(
                Date.parse(first) + 30 * 86_400_000,
                Math.max(...windows.map((w) => Date.parse(w.end))),
              ),
            ),
          ]
        : [];
      const [options, nearbyResults] = await Promise.all([
        this.options(participants, constraints, false, undefined, {
          query: `${query} ${topics.join(" ")}`,
        }),
        nearby(topics, dates),
      ]);
      return {
        options: options.slice(0, 4),
        topics,
        nearby: nearbyResults,
        meetupOptions: nearbyResults.leads.flatMap((lead, index) => {
          const start = meetupStart(windows, lead.date);
          return start
            ? [
                {
                  listingIndex: index + 1,
                  title: lead.title,
                  venue: lead.venue,
                  start,
                  durationMinutes: meetupDurationMinutes,
                },
              ]
            : [];
        }),
        recommendations: options.slice(0, 4).map(({ activity }) => ({
          activityId: activity.id,
          explanation: `${activityLabels(activity).title}: ₩${activity.cost}/person; ${activity.tags.join(", ")}.`,
        })),
      };
    }
    const options = await this.options(
      participants,
      constraints,
      false,
      undefined,
      {
        query,
      },
    );
    if (!options.length) return { options, recommendations: [] };
    const response = await this.model.generate(
      catalogPrompt,
      z.object({
        recommendations: z
          .array(
            z.object({
              activityId: z.string().uuid(),
              explanation: z.string().max(500),
            }),
          )
          .max(8),
      }),
      { query, options },
    );
    return {
      options,
      recommendations: response.recommendations.flatMap((r) => {
        const entry = options.find((o) => o.activity.id === r.activityId);
        if (!entry) return [];
        // The model ranks real IDs. Render facts from the catalog rather than
        // publishing potentially invented prices/venues in model explanations.
        return [
          {
            activityId: entry.activity.id,
            explanation: `${entry.activity.title}: ₩${entry.activity.cost}/person; ${entry.activity.tags.join(", ")}.`,
          },
        ];
      }),
    };
  }
}

export const catalogPrompt =
  "You are the catalog event agent. Explain which supplied feasible options fit the query. Return ONLY supplied activity IDs, never invent events, prices, availability or reservations.";
