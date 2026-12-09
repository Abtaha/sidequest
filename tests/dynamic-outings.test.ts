import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import * as s from "../src/server/db/schema";
import { EventAgent } from "../src/server/sidequest/events";
import { MemoryService } from "../src/server/sidequest/memory";
import { specificTimeChange } from "../src/server/sidequest/outing";
import { NegotiationService } from "../src/server/sidequest/negotiation";
import { type NearbyLookup } from "../src/server/sidequest/nearby-events";
import { database } from "./database";
import { QueueModel } from "./scripted-model";

const at = (hour: number) =>
  `2099-01-03T${String(hour).padStart(2, "0")}:00:00.000Z`;
const [host, guest] = ["outing-host", "outing-guest"] as const;
const review = {
  activity: "FITS",
  time: "FITS",
  location: "FITS",
  cost: "FITS",
};
const outing = {
  title: "Gapcheon riverside walk",
  location: "Public riverside entrance, Daejeon",
  kind: "WALK",
  durationMinutes: 60,
} as const;

async function scenario(
  nearby?: NearbyLookup,
  intent = "Find a relaxed outing in Daejeon",
) {
  const fixture = await database();
  const { db } = fixture;
  const model = Object.assign(new QueueModel([]), { structuredReviews: true });
  const service = new NegotiationService(
    db,
    model,
    new MemoryService(db, model),
    undefined,
    undefined,
    nearby,
  );
  try {
    for (const id of [host, guest]) {
      await db.insert(s.user).values({
        id,
        name: id,
        email: `${id}@example.invalid`,
        emailVerified: false,
      });
      await db
        .insert(s.profiles)
        .values({ userId: id, sharing: true, discoverable: true });
      await db
        .insert(s.availability)
        .values({ userId: id, start: new Date(at(4)), end: new Date(at(11)) });
      await db.insert(s.userMemories).values({
        userId: id,
        key: "interest:music",
        category: "INTEREST",
        content: `Enjoys live jazz music. Private note for ${id}.`,
        scope: "PERSISTENT",
        confidence: 100,
        explicit: true,
      });
    }
    const quest = await service.create(host, {
      requestId: randomUUID(),
      intent,
      constraints: {},
    });
    const n = await service.start(host, quest.id);
    return { ...fixture, model, service, n };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

it("lets a Scout organize a walk, counter 2 pm with 5 pm, and obtain new exact-version approvals", async () => {
  const { db, close, service, model, n } = await scenario();
  try {
    model.replies.push(
      {
        type: "PROPOSE",
        content: "Let’s take a walk.",
        focus: "ACTIVITY",
        review: null,
        plan: { create: outing, start: at(5) },
      },
      {
        type: "ACCEPT",
        content: "My user needs a different time.",
        focus: "TIME",
        review: { ...review, time: "BLOCKED" },
      },
      {
        type: "INFORM",
        content: "My user can go later.",
        focus: "TIME",
        review: { ...review, time: "BLOCKED" },
        plan: { moveTo: at(8) },
      },
      {
        content: "That time works for my user.",
        focus: "FIT",
        review,
      },
      {
        type: "ACCEPT",
        content: "That works for my user too.",
        focus: "FIT",
        review,
      },
    );
    expect((await service.run(host, n.id)).status).toBe("AWAITING_APPROVAL");
    expect(model.inputs[1]?.data).toMatchObject({
      reviewStage: "review_current_proposal",
      proposal: { plan: { start: at(5) } },
    });
    expect(model.inputs[1]?.data).not.toHaveProperty("options");
    expect(model.inputs[2]?.data).toMatchObject({
      reviewStage: "select_counter",
      proposal: { plan: { start: at(5) } },
      counterReview: {
        dimensions: { ...review, time: "BLOCKED" },
        reason: "My user needs a different time.",
      },
    });
    expect(model.inputs[2]?.data).toHaveProperty("sharedTimes");
    expect(model.inputs[3]?.data).toMatchObject({
      reviewStage: "review_current_proposal",
      proposal: { plan: { start: at(8) } },
    });
    const versions = (
      await db
        .select()
        .from(s.proposals)
        .where(eq(s.proposals.negotiationId, n.id))
    ).sort((a, b) => a.version - b.version);
    const [original, revised] = versions;
    expect(versions).toHaveLength(2);
    expect(original!.plan.start).toBe(at(5));
    expect(revised!.plan).toMatchObject({
      start: at(8),
      end: at(9),
      outing,
      activityId: original!.plan.activityId,
    });
    expect(revised!.activitySnapshot.selfOrganized).toBe(true);
    const messages = await db
      .select()
      .from(s.agentMessages)
      .where(eq(s.agentMessages.conversationId, n.conversationId));
    expect(messages.map((m) => m.type).sort()).toEqual([
      "ACCEPT",
      "ACCEPT",
      "COUNTER",
      "PROPOSE",
    ]);
    expect(messages.find((m) => m.type === "COUNTER")?.payload).toEqual({
      focus: "TIME",
      changes: ["time"],
    });
    expect(await db.select().from(s.activities)).toHaveLength(0);

    const approve = (actor: string, p: typeof s.proposals.$inferSelect) =>
      service.approve(actor, {
        negotiationId: n.id,
        proposalId: p.id,
        hash: p.hash,
        approved: true,
      });
    await expect(approve(host, original!)).rejects.toThrow(
      "not awaiting approval",
    );
    expect((await approve(host, revised!)).status).toBe("AWAITING_APPROVAL");
    expect((await approve(guest, revised!)).status).toBe("CONFIRMED");
  } finally {
    await close();
  }
});

it("passes shared interest categories to the Event Agent and creates a meetup linked to its returned listing", async () => {
  const lead = {
    title: "Daejeon Jazz Concert",
    url: "https://example.org/concert",
    date: "2099-01-03",
    venue: "Daejeon Arts Center",
  };
  const lookup = vi
    .fn<NearbyLookup>()
    .mockResolvedValue({ status: "searched", leads: [lead] });
  const { db, close, service, model, n } = await scenario(lookup);
  try {
    model.replies.push(
      {
        type: "CONSULT_EVENTS",
        content: "Check for concerts in the city.",
        focus: "ACTIVITY",
        review: null,
      },
      {
        type: "PROPOSE",
        content: "Could we meet outside before the concert?",
        focus: "ACTIVITY",
        review: null,
        plan: { listingIndex: 1 },
      },
      { type: "ACCEPT", content: "My user can make it.", focus: "FIT", review },
      { type: "ACCEPT", content: "Works for my user.", focus: "FIT", review },
    );
    expect((await service.run(host, n.id)).status).toBe("AWAITING_APPROVAL");
    expect(lookup).toHaveBeenCalledExactlyOnceWith(
      ["live music"],
      ["2099-01-03", "2099-01-03"],
    );
    const [proposal] = await db
      .select()
      .from(s.proposals)
      .where(eq(s.proposals.negotiationId, n.id));
    expect(proposal?.plan.outing?.reference).toEqual({
      title: lead.title,
      url: lead.url,
      date: lead.date,
    });
  } finally {
    await close();
  }
});

it("proposes an explicitly named catalog slot without asking the model to select the time", async () => {
  const { db, close, service, model } = await scenario();
  try {
    const [museum] = await db
      .insert(s.activities)
      .values({
        title: "National Science Museum visit",
        location: "Daejeon",
        description: "Test fixture",
        category: "ART",
        tags: ["museum"],
        cost: 0,
        capacity: 5,
        start: new Date(at(4)),
        end: new Date(at(9)),
        synthetic: false,
      })
      .returning();
    const start = async (time: string) => {
      const quest = await service.create(host, {
        requestId: randomUUID(),
        intent: `Propose the catalog National Science Museum visit at ${time} KST for one hour.`,
        constraints: {},
      });
      return service.start(host, quest.id, [guest]);
    };
    const available = await start("3 PM");
    await service.tick(available.id);
    const [proposal] = await db
      .select()
      .from(s.proposals)
      .where(eq(s.proposals.negotiationId, available.id));
    expect(proposal?.plan).toMatchObject({
      activityId: museum!.id,
      start: at(6),
      end: at(7),
    });
    expect((await service.load(available.id)).n.status).toBe("NEGOTIATING");
    const closed = await start("7 PM");
    expect(await service.run(host, closed.id)).toMatchObject({
      status: "AWAITING_USER_INPUT",
      activeProposalId: null,
      calls: 0,
    });
    expect(model.inputs).toHaveLength(0);
  } finally {
    await close();
  }
});

it("can move a catalog walk past its original window while preserving fixed organizer times", async () => {
  const { db, close, service, model, n } = await scenario();
  try {
    const base = {
      location: "Daejeon",
      description: "Test fixture",
      cost: 0,
      capacity: 5,
      start: new Date(at(5)),
      end: new Date(at(6)),
      synthetic: false,
    };
    const [walk, concert] = await db
      .insert(s.activities)
      .values([
        {
          ...base,
          title: "Arboretum walk",
          category: "OUTDOOR",
          tags: ["walking"],
        },
        { ...base, title: "Jazz concert", category: "MUSIC", tags: ["music"] },
      ])
      .returning();
    const members = await service.participants([host, guest], {});
    const agent = new EventAgent(db, model);
    const [original] = await agent.options(members, {}, false, walk!.id);
    const [fixed] = await agent.options(members, {}, false, concert!.id);
    await service.execute(n.id, {
      turn: 0,
      actor: host,
      action: {
        type: "PROPOSE",
        recipientId: guest,
        content: "Arboretum walk",
        proposalHash: null,
        plan: original!.plan,
      },
    });
    await service.revise(host, {
      negotiationId: n.id,
      requestId: randomUUID(),
      instruction: "Can we move the walk to 5 pm?",
      constraints: {},
    });
    model.replies.push(
      { type: "ACCEPT", content: "My user can make it.", focus: "FIT", review },
      { type: "ACCEPT", content: "Works for my user.", focus: "FIT", review },
    );
    expect((await service.run(host, n.id)).status).toBe("AWAITING_APPROVAL");
    const versions = await db
      .select()
      .from(s.proposals)
      .where(eq(s.proposals.negotiationId, n.id));
    expect(versions.find((p) => p.version === 2)?.plan).toMatchObject({
      start: at(8),
      outing: { title: walk!.title },
    });
    await expect(
      agent.moveOuting(n.conversationId, fixed!.plan, at(8), members, {}),
    ).rejects.toThrow("listed hours");
    await expect(
      agent.moveOuting(n.conversationId, original!.plan, at(11), members, {}),
    ).rejects.toThrow("availability");
    expect(
      (
        await db
          .select()
          .from(s.activities)
          .where(eq(s.activities.id, walk!.id))
      )[0]?.end.toISOString(),
    ).toBe(at(6));
  } finally {
    await close();
  }
});

it("offers group-organized board games after one empty search and keeps human approval", async () => {
  let lookups = 0;
  const { close, service, model, n } = await scenario(async () => {
    lookups++;
    return { status: "searched", leads: [] };
  }, "Find a board game we can play together");
  try {
    model.replies.push(
      {
        type: "CONSULT_EVENTS",
        content: "Look for board games.",
        focus: "ACTIVITY",
        review: null,
      },
      { content: "Board games work for my user.", focus: "FIT", review },
      { content: "The proposed time fits.", focus: "FIT", review },
    );
    const state = await service.run(host, n.id);
    expect(state.status).toBe("AWAITING_APPROVAL");
    expect(state.activeProposalId).toBeTruthy();
    expect(lookups).toBe(1);
  } finally {
    await close();
  }
});

it("asks the human when a second lookup cannot advance a fixed event request", async () => {
  let lookups = 0;
  const { close, service, model, n } = await scenario(async () => {
    lookups++;
    return { status: "searched", leads: [] };
  }, "Find a jazz concert with tickets");
  try {
    model.replies.push(
      {
        type: "CONSULT_EVENTS",
        content: "Look for public listings.",
        focus: "ACTIVITY",
        review: null,
      },
      {
        type: "CONSULT_EVENTS",
        content: "Try another search for jazz.",
        focus: "ACTIVITY",
        review: null,
      },
    );
    const state = await service.run(host, n.id);
    expect(state.status).toBe("AWAITING_USER_INPUT");
    expect(state.activeProposalId).toBeNull();
    expect(lookups).toBe(1);
  } finally {
    await close();
  }
});

it.each([
  ["Please move it to 17:00 KST.", at(8)],
  ["Move the walk to 5 pm.", at(8)],
  ["Let’s meet at 5 p.m.", at(8)],
  ["Reschedule it to 12 am.", "2099-01-02T15:00:00.000Z"],
  ["", undefined],
  ["　 っ🌱", undefined],
  ["Move it to 5", undefined],
  ["Move it to 25:00.", undefined],
  ["Meet at 5 pm tomorrow.", undefined],
  ["Move it to 5 pm or to 6 pm.", undefined],
  ["Move it indoors and meet at 6 pm.", undefined],
  ["Move it indoors, at 6 pm.", undefined],
  ["Move it later if it’s free at 6 pm.", undefined],
  ["Maybe meet at 6 pm?", undefined],
  ["Move it now.", undefined],
])("handles exact or ambiguous revision time %s", (input, expected) => {
  expect(specificTimeChange(input, at(6))).toBe(expected);
});
