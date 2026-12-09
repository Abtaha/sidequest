import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { and, asc, eq, inArray } from "drizzle-orm";
import { after } from "next/server";
import { negotiationEvents } from "../db/schema";
import type { Database } from "./storage";

type Value = string | number | boolean | string[];
type Properties = Record<string, Value>;
type Audit = typeof negotiationEvents.$inferSelect;
type Capture = {
  event: string;
  uuid: string;
  timestamp: string;
  properties: Properties & { distinct_id: string };
};
const failureCodes = new Set([
  "AGENT_ENDED_NEGOTIATION",
  "CONTACT_PERMISSION_CHANGED",
  "GROUP_NEEDS_ANOTHER_OPTION",
  "HUMAN_REJECTED",
  "MODEL_OR_CONTEXT_FAILURE",
  "PROPOSAL_EXPIRED",
  "RESOURCE_BUDGET_EXHAUSTED",
]);
const decisionFocuses = new Set([
  "ACTIVITY",
  "TIME",
  "LOCATION",
  "COST",
  "GROUP",
  "FIT",
  "MISSING_INFO",
]);
type Revision = { id: string; startTurn: number; createdAt: Date };

function config() {
  const token = process.env.POSTHOG_PROJECT_TOKEN?.trim();
  if (!token) return;
  const base = process.env.POSTHOG_HOST ?? "https://us.i.posthog.com";
  if (!URL.canParse(base)) return;
  const host = new URL(base);
  const local =
    process.env.NODE_ENV !== "production" && host.hostname === "127.0.0.1";
  if (host.protocol !== "https:" && !(local && host.protocol === "http:"))
    return;
  return {
    token,
    url: new URL("/batch/", host),
    studyId: process.env.POSTHOG_STUDY_ID?.trim() ?? "sidequest-course",
  };
}
type Config = NonNullable<ReturnType<typeof config>>;
export const activeStudy = () => config()?.studyId;
function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
export function studyRunCode(studyId: string, negotiationId: string) {
  return digest(`${studyId}:${negotiationId}`).slice(0, 10).toUpperCase();
}
function eventUuid(key: string) {
  const hex = digest(key);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
function capture(
  settings: Config,
  scope: "participant" | "negotiation",
  id: string,
  event: string,
  properties: Properties,
  key: string,
  at: Date,
): Capture {
  return {
    event,
    uuid: eventUuid(`${settings.studyId}:${scope}:${id}:${key}:${event}`),
    timestamp: at.toISOString(),
    properties: {
      ...properties,
      distinct_id: `${scope}_${digest(`${settings.studyId}:${id}`).slice(0, 32)}`,
      $process_person_profile: false,
      $geoip_disable: true,
      study_id: settings.studyId,
      measurement_scope: scope,
    },
  };
}
async function send(settings: Config, batch: Capture[]) {
  if (!batch.length) return;
  const body = JSON.stringify({ api_key: settings.token, batch });
  const retryDelays = [250, 750];
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(settings.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(2_500),
    }).catch(() => undefined);
    await response?.body?.cancel().catch(() => undefined);
    if (response?.ok) return;

    const status = response?.status;
    const transient =
      status === undefined || status === 408 || status === 429 || status >= 500;
    const retryDelay = retryDelays[attempt];
    const retryAfter = response?.headers.get("retry-after");
    const retryAfterMs = retryAfter
      ? /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000
        : Date.parse(retryAfter) - Date.now()
      : 0;
    if (!transient || retryDelay === undefined || retryAfterMs > 1500)
      throw new CaptureError(status);
    await delay(Math.max(retryDelay, retryAfterMs || 0));
  }
}

class CaptureError extends Error {
  constructor(readonly status?: number) {
    super("PostHog capture failed");
  }
}

function enqueue(work: (settings: Config) => Promise<void>) {
  const settings = config();
  if (!settings) return;
  after(async () => {
    try {
      await work(settings);
    } catch (error) {
      console.warn("SideQuest study analytics delivery failed", {
        reason:
          error instanceof CaptureError
            ? (error.status ?? "network_or_timeout")
            : "audit_read_or_write",
      });
    }
  });
}
type ParticipantEvent =
  | "scout message completed"
  | "friend request sent"
  | "friend request accepted"
  | "friend request declined"
  | "friend request cancelled"
  | "friend removed"
  | "person blocked"
  | "person unblocked"
  | "profile privacy changed";

export function publishParticipant(
  id: string,
  event: ParticipantEvent,
  properties: Properties,
  key: string,
  at = new Date(),
) {
  enqueue((settings) =>
    send(settings, [
      capture(settings, "participant", id, event, properties, key, at),
    ]),
  );
}

function project(settings: Config, row: Audit, revisions: Revision[]) {
  const d = row.detail;
  const props: Properties = {};
  props.study_run_code = studyRunCode(settings.studyId, row.negotiationId);
  if (typeof d.version === "number") props.proposal_version = d.version;
  const turn = row.type === "REVISION_REQUESTED" ? d.startTurn : d.turn;
  if (typeof turn === "number") props.turn_number = turn;
  const revision =
    typeof turn === "number"
      ? revisions.find((item) => item.startTurn <= turn)
      : undefined;
  if (revision)
    props.revision_attempt_id = digest(
      `${settings.studyId}:${revision.id}`,
    ).slice(0, 24);
  const make = (event: string) =>
    capture(
      settings,
      "negotiation",
      row.negotiationId,
      event,
      props,
      row.id,
      row.createdAt,
    );
  switch (row.type) {
    case "STARTED":
      props.participant_count = Array.isArray(d.participants)
        ? d.participants.length
        : 0;
      props.matching_mode = d.flexibleGroup ? "automatic" : "directed";
      return [make("negotiation started")];
    case "PROPOSAL_CREATED":
      if (typeof d.focus === "string" && decisionFocuses.has(d.focus))
        props.decision_focus = d.focus;
      props.outing_type = d.selfOrganized
        ? d.hasListing
          ? "listing meetup"
          : "group organized"
        : "catalog";
      if (Array.isArray(d.changes))
        props.changed_fields = d.changes.filter(
          (field): field is string =>
            field === "activity" ||
            field === "time" ||
            field === "location" ||
            field === "cost",
        );
      return [
        make(d.action === "COUNTER" ? "counteroffer made" : "proposal drafted"),
      ];
    case "TURN_COMMITTED":
      if (d.status === "AWAITING_APPROVAL") return [make("proposal ready")];
      if (d.status === "FAILED") {
        props.reason =
          d.action === "WITHDRAW"
            ? "GROUP_NEEDS_ANOTHER_OPTION"
            : "AGENT_ENDED_NEGOTIATION";
        return [make("negotiation failed")];
      }
      return [];
    case "FAILED":
      props.reason =
        typeof d.reason === "string" && failureCodes.has(d.reason)
          ? d.reason
          : typeof d.reason === "string" &&
              d.reason.startsWith("INVALID_ACTION:")
            ? "INVALID_ACTION"
            : "OTHER";
      return [make("negotiation failed")];
    case "REVISION_REQUESTED":
      return [make("revision requested")];
    case "HUMAN_APPROVED":
      if (d.status === "CONFIRMED" && revision)
        props.revision_elapsed_ms = Math.max(
          0,
          +row.createdAt - +revision.createdAt,
        );
      return d.status === "CONFIRMED"
        ? [make("proposal approved"), make("plan confirmed")]
        : [make("proposal approved")];
    case "HUMAN_REJECTED":
      return [make("proposal declined")];
    case "HUMAN_INPUT_REQUESTED":
      return [make("scout asked for input")];
    case "GROUP_UPDATED":
      props.participant_count = Array.isArray(d.participants)
        ? d.participants.length
        : 0;
      return [make("negotiation group changed")];
    case "EVENT_OPTIONS": {
      const result = d.result;
      if (
        result &&
        typeof result === "object" &&
        "nearby" in result &&
        result.nearby &&
        typeof result.nearby === "object"
      ) {
        const nearby = result.nearby;
        props.search_available =
          "status" in nearby && nearby.status === "searched";
        props.listing_count =
          "leads" in nearby && Array.isArray(nearby.leads)
            ? nearby.leads.length
            : 0;
      }
      return [make("event scout consulted")];
    }
    default:
      return [];
  }
}

export function publishNegotiation(db: Database, id: string) {
  enqueue(async (settings) => {
    const rows = await db
      .select()
      .from(negotiationEvents)
      .where(eq(negotiationEvents.negotiationId, id))
      .orderBy(asc(negotiationEvents.createdAt));
    if (
      !rows.some(
        (row) =>
          row.type === "STARTED" && row.detail.studyId === settings.studyId,
      )
    )
      return;
    const unsent = rows.filter((row) => !row.analyticsSentAt);
    if (!unsent.length) return;
    const revisions = rows
      .flatMap((row) =>
        row.type === "REVISION_REQUESTED" &&
        typeof row.detail.startTurn === "number"
          ? [
              {
                id: row.id,
                startTurn: row.detail.startTurn,
                createdAt: row.createdAt,
              },
            ]
          : [],
      )
      .sort((a, b) => b.startTurn - a.startTurn);
    await send(
      settings,
      unsent.flatMap((row) => project(settings, row, revisions)),
    );
    await db
      .update(negotiationEvents)
      .set({ analyticsSentAt: new Date() })
      .where(
        and(
          eq(negotiationEvents.negotiationId, id),
          inArray(
            negotiationEvents.id,
            unsent.map((row) => row.id),
          ),
        ),
      );
  });
}
