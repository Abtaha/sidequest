import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import * as s from "../src/server/db/schema";
import { NegotiationService } from "../src/server/sidequest/negotiation";
import { MemoryService } from "../src/server/sidequest/memory";
import { seed, syntheticIds } from "../src/server/sidequest/seed";
import {
  publishNegotiation,
  studyRunCode,
} from "../src/server/sidequest/study-analytics";
import { database } from "./database";
import { QueueModel } from "./scripted-model";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const { deferred } = vi.hoisted(() => ({
  deferred: [] as (() => Promise<void>)[],
}));
vi.mock("next/server", () => ({
  after: (task: () => Promise<void>) => deferred.push(task),
}));
afterEach(() => {
  deferred.length = 0;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("retries committed audit records with stable identities and sends only study measurements", async () => {
  vi.stubEnv("POSTHOG_PROJECT_TOKEN", "phc_local_test");
  vi.stubEnv("POSTHOG_HOST", "http://127.0.0.1:6543");
  vi.stubEnv("POSTHOG_STUDY_ID", "course-pilot");
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () => new Response(null, { status: 401 }))
    .mockImplementationOnce(async () => new Response(null, { status: 503 }))
    .mockRejectedValueOnce(new TypeError("network unavailable"))
    .mockImplementation(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  const fixture = await database();
  try {
    await seed(fixture.db);
    const [owner, guest] = syntheticIds;
    const model = new QueueModel([]);
    const service = new NegotiationService(
      fixture.db,
      model,
      new MemoryService(fixture.db, model),
    );
    const start = async (studyId?: string) => {
      const quest = await service.create(owner!, {
        intent: "Private planning request",
        constraints: {},
        requestId: randomUUID(),
      });
      return service.start(owner!, quest.id, [guest!], studyId);
    };
    const prior = await start();
    publishNegotiation(fixture.db, prior.id);
    await deferred.shift()?.();
    expect(fetch).not.toHaveBeenCalled();

    const current = await start("course-pilot");
    await fixture.db.insert(s.negotiationEvents).values([
      {
        negotiationId: current.id,
        type: "HUMAN_INPUT_REQUESTED",
        detail: { question: "Private calendar question" },
      },
      {
        negotiationId: current.id,
        type: "FAILED",
        detail: { reason: "INVALID_ACTION: private plan details" },
      },
      {
        negotiationId: current.id,
        type: "EVENT_OPTIONS",
        detail: {
          result: {
            nearby: {
              status: "searched",
              leads: [{ title: "Private listing title" }],
            },
          },
        },
      },
      {
        negotiationId: current.id,
        type: "REVISION_REQUESTED",
        detail: { startTurn: 4, version: 1 },
      },
      {
        negotiationId: current.id,
        type: "HUMAN_APPROVED",
        detail: { turn: 7, version: 2, status: "CONFIRMED" },
      },
      {
        negotiationId: current.id,
        type: "REVISION_REQUESTED",
        detail: { startTurn: 8, version: 2 },
      },
    ]);

    publishNegotiation(fixture.db, current.id);
    await deferred.shift()?.();
    expect(
      (
        await fixture.db
          .select()
          .from(s.negotiationEvents)
          .where(eq(s.negotiationEvents.negotiationId, current.id))
      ).every((e) => e.analyticsSentAt === null),
    ).toBe(true);
    publishNegotiation(fixture.db, current.id);
    await deferred.shift()?.();
    publishNegotiation(fixture.db, current.id);
    await deferred.shift()?.();
    expect(fetch).toHaveBeenCalledTimes(4);
    const bodies = fetch.mock.calls.map(([, init]) =>
      z.string().parse(init?.body),
    );
    expect(bodies[0]).toBe(bodies[1]);
    expect(bodies[1]).toBe(bodies[2]);
    expect(bodies[2]).toBe(bodies[3]);
    const payload = z
      .object({
        batch: z.array(
          z.object({
            event: z.string(),
            properties: z.record(z.unknown()),
          }),
        ),
      })
      .parse(JSON.parse(bodies[1]!) as unknown);
    expect(
      payload.batch.find((row) => row.event === "negotiation started")
        ?.properties,
    ).toMatchObject({
      participant_count: 2,
      study_run_code: studyRunCode("course-pilot", current.id),
      measurement_scope: "negotiation",
      $process_person_profile: false,
    });
    expect(
      payload.batch.find((row) => row.event === "negotiation failed")
        ?.properties,
    ).toMatchObject({ reason: "INVALID_ACTION" });
    expect(
      payload.batch.find((row) => row.event === "event scout consulted")
        ?.properties,
    ).toMatchObject({ listing_count: 1, search_available: true });
    const attempts = payload.batch
      .filter((row) => row.event === "revision requested")
      .map((row) => row.properties);
    const confirmed = payload.batch.find(
      (row) => row.event === "plan confirmed",
    )?.properties;
    expect(
      new Set(attempts.map((attempt) => attempt.revision_attempt_id)).size,
    ).toBe(2);
    expect(confirmed?.revision_attempt_id).toBe(
      attempts.find((attempt) => attempt.turn_number === 4)
        ?.revision_attempt_id,
    );
    expect(confirmed?.revision_elapsed_ms).toBeGreaterThanOrEqual(0);
    expect(bodies[1]).not.toMatch(
      /synthetic-user|Private|private plan details|actor|calendar|title/,
    );
    expect(bodies[1]).not.toContain(current.id);
  } finally {
    await fixture.close();
  }
});
