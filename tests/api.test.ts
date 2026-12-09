import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { database } from "./database";
import { QueueModel } from "./scripted-model";
import { MemoryService } from "../src/server/sidequest/memory";
import { ScoutService } from "../src/server/sidequest/scout";
import { NegotiationService } from "../src/server/sidequest/negotiation";
import { seed, syntheticIds } from "../src/server/sidequest/seed";
const mocks = vi.hoisted(() => ({ services: vi.fn() }));
vi.mock("../src/server/sidequest/services", () => ({
  services: mocks.services,
}));
vi.mock("../src/server/db", () => ({ db: {} }));
vi.mock("../src/server/better-auth", () => ({ auth: {} }));
import { appRouter } from "../src/server/api/root";
import type { createTRPCContext } from "../src/server/api/trpc";
let f: Awaited<ReturnType<typeof database>>;
type Context = Awaited<ReturnType<typeof createTRPCContext>>;
function caller(userId?: string) {
  const now = new Date();
  const session: Context["session"] = userId
    ? {
        user: {
          id: userId,
          name: "Synthetic user",
          email: `${userId}@example.invalid`,
          emailVerified: false,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
        session: {
          id: randomUUID(),
          userId,
          token: "synthetic-test-session",
          createdAt: now,
          updatedAt: now,
          expiresAt: new Date(+now + 60000),
          ipAddress: null,
          userAgent: null,
        },
      }
    : null;
  return appRouter.createCaller({ db: f.db, session, headers: new Headers() });
}
beforeAll(async () => {
  f = await database();
  await seed(f.db, new Date("2099-01-01T00:00:00Z"));
  const model = new QueueModel([]),
    memory = new MemoryService(f.db, model),
    negotiation = new NegotiationService(f.db, model, memory);
  mocks.services.mockReturnValue({
    memory,
    scout: new ScoutService(f.db, model, memory, negotiation),
    negotiation,
  });
});
afterAll(async () => {
  await f.close();
});
it("requires a server session for every user-scoped router", async () => {
  const api = caller();
  for (const call of [
    () => api.profile.get(),
    () => api.memory.list(),
    () => api.scout.listConversations(),
    () => api.people.connections(),
    () => api.people.directory({}),
    () => api.sidequest.list(),
  ])
    await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});
it("uses recurring availability from Scout chat to discover a match next week", async () => {
  const { user } = await import("../src/server/db/schema");
  const ids = ["weekly-test-owner", "weekly-test-peer"];
  await f.db.insert(user).values(
    ids.map((id) => ({
      id,
      name: id,
      email: `${id}@example.invalid`,
    })),
  );
  const [owner, peer] = [caller(ids[0]), caller(ids[1])];
  for (const api of [owner, peer]) {
    await api.profile.update({
      discoverable: true,
      sharing: true,
      openDiscovery: false,
      circle: "weekly-test",
      constraints: {},
    });
  }

  const oldWindow = {
    start: new Date("2020-01-01T00:00:00Z"),
    end: new Date("2020-01-01T03:00:00Z"),
  };
  await owner.profile.updateAvailability({ windows: [oldWindow] });
  await peer.profile.updateAvailability({
    windows: [],
    weeklyAvailability: [{ day: 1, start: 15 * 60, end: 17 * 60 }],
  });
  const request = {
    requestId: randomUUID(),
    content: "I’m free Monday to Friday from 2 to 6 pm.",
  };
  const saved = await owner.scout.sendMessage(request);
  expect(saved.message.content).toContain("14:00–18:00 KST");
  expect(saved.planningQuestId).toBeUndefined();
  const ambiguous = await owner.scout.sendMessage({
    requestId: randomUUID(),
    content: "I'm free weekdays from 2 to 6.",
  });
  expect(ambiguous.message.content).toContain(
    "What start and end times should I save?",
  );
  await owner.scout.sendMessage({
    requestId: randomUUID(),
    content: "I can't do Fridays anymore.",
  });
  await owner.scout.sendMessage(request);
  const updated = await owner.profile.get();
  await expect(
    owner.profile.updateAvailability({
      weeklyAvailability: [{ day: 1, start: 480, end: 600 }],
      expectedWeeklyAvailability: [],
      windows: [],
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await owner.profile.get()).availability[0]).toMatchObject(oldWindow);
  expect(updated.profile?.weeklyAvailability).toEqual(
    [1, 2, 3, 4].map((day) => ({ day, start: 14 * 60, end: 18 * 60 })),
  );
  expect(updated.availability[0]).toMatchObject(oldWindow);
  const nextMonday = new Date(
    Math.floor((Date.now() + 9 * 3600000) / 86400000) * 86400000,
  );
  nextMonday.setUTCDate(
    nextMonday.getUTCDate() + ((8 - nextMonday.getUTCDay()) % 7 || 7) + 7,
  );
  nextMonday.setUTCHours(6, 0, 0, 0);
  const quest = await owner.sidequest.create({
    requestId: randomUUID(),
    intent: "Hang out",
    constraints: {
      windows: [
        {
          start: nextMonday.toISOString(),
          end: new Date(+nextMonday + 3600000).toISOString(),
        },
      ],
    },
  });
  const negotiation = await owner.sidequest.startNegotiation({
    sidequestId: quest.id,
  });
  expect(
    (await peer.sidequest.list()).map((row) => row.negotiation?.id),
  ).toContain(negotiation.id);
});
it("only resolves accepted friends for named Scout requests and keeps that group fixed", async () => {
  const { user } = await import("../src/server/db/schema");
  const ids = ["named-owner", "named-emma", "named-nash", "named-stranger"];
  await f.db.insert(user).values(
    ids.map((id, index) => ({
      id,
      name: ["Owner", "Emma Kim", "Nash", "Emma"][index]!,
      email: `${id}@example.invalid`,
    })),
  );
  const owner = caller(ids[0]),
    emma = caller(ids[1]),
    nash = caller(ids[2]);
  for (const id of ids) {
    await caller(id).profile.update({
      discoverable: true,
      sharing: true,
      openDiscovery: false,
      circle: "named-friends",
      constraints: {},
    });
  }
  const invite = (personId: string) =>
    owner.people.changeConnection({ personId, action: "request" });
  const message = () =>
    owner.scout.sendMessage({
      requestId: randomUUID(),
      content: "i wanna hang out with emma and nash",
    });
  await invite(ids[1]!);
  const pending = await message();
  expect(pending.message.content).toContain(
    "couldn’t find emma in your friends list",
  );
  expect(pending.planningQuestId).toBeUndefined();
  await emma.people.changeConnection({ personId: ids[0]!, action: "accept" });
  await invite(ids[2]!);
  await nash.people.changeConnection({ personId: ids[0]!, action: "accept" });
  const request = (content: string) =>
    owner.scout.sendMessage({ requestId: randomUUID(), content });
  const unbound = await request(
    "Could you find a board game Emma Kim and Public Stranger and I can play together?",
  );
  expect(unbound.planningQuestId).toBeUndefined();
  expect(unbound.message.content).toContain(
    "Public Stranger in your friends list",
  );
  const ready = await request(
    "Could you find a board game Emma Kim, Nash, and I can play together?",
  );
  expect(ready.message.content).toContain("Emma Kim and Nash");
  const negotiation = await owner.sidequest.startNegotiation({
    sidequestId: ready.planningQuestId!,
    candidateIds: [ids[3]!],
  });
  const detail = await owner.sidequest.getNegotiation({ id: negotiation.id });
  expect(detail.participants).toEqual(ids.slice(0, 3));
  const second = await message();
  await owner.people.changeConnection({ personId: ids[2]!, action: "remove" });
  await expect(
    owner.sidequest.startNegotiation({ sidequestId: second.planningQuestId! }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("keeps friendship mutual, hides private profiles and cuts off blocked Scout contact", async () => {
  const { user } = await import("../src/server/db/schema");
  const ids = ["friend-test-alex", "friend-test-bailey", "friend-test-casey"];
  await f.db.insert(user).values(
    ids.map((id) => ({
      id,
      name: id,
      email: `${id}@example.invalid`,
      emailVerified: false,
    })),
  );
  const [alex, bailey, casey] = ids.map(caller) as [
    ReturnType<typeof caller>,
    ReturnType<typeof caller>,
    ReturnType<typeof caller>,
  ];
  const [alexId, baileyId, caseyId] = ids as [string, string, string];
  const publicProfile = {
    discoverable: true,
    openDiscovery: false,
    sharing: true,
    circle: "friends-test",
    constraints: {},
  };
  for (const api of [alex, bailey, casey])
    await api.profile.update(publicProfile);
  const request = (api: typeof alex, personId: string) =>
    api.people.changeConnection({ personId, action: "request" });
  const accept = (api: typeof alex, personId: string) =>
    api.people.changeConnection({ personId, action: "accept" });
  const start = async (api: typeof alex, personId: string) => {
    const quest = await api.sidequest.create({
      requestId: randomUUID(),
      intent: "Find a time to go for a walk.",
      constraints: {},
    });
    return api.sidequest.startNegotiation({
      sidequestId: quest.id,
      candidateIds: [personId],
    });
  };
  expect(await alex.people.directory({ query: baileyId })).toEqual([
    { id: baileyId, name: baileyId },
  ]);
  await request(alex, baileyId);
  await request(alex, baileyId);
  expect((await bailey.people.connections()).incoming).toEqual([
    { id: alexId, name: alexId },
  ]);
  expect((await alex.people.connections()).friends).toEqual([]);
  await expect(accept(alex, baileyId)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(accept(casey, baileyId)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await accept(bailey, alexId);
  expect((await alex.people.connections()).friends).toEqual([
    { id: baileyId, name: baileyId, canPlan: true },
  ]);

  await request(casey, baileyId);
  await bailey.profile.update({ ...publicProfile, discoverable: false });
  expect(await casey.people.directory({ query: baileyId })).toEqual([]);
  expect((await casey.people.connections()).outgoing).toEqual([]);
  expect((await bailey.people.connections()).incoming).toEqual([]);
  expect((await alex.people.connections()).friends).toHaveLength(1);
  await expect(request(casey, baileyId)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(start(casey, baileyId)).rejects.toThrow(
    "Private profiles can only plan with existing friends",
  );
  const plan = await start(alex, baileyId);
  await alex.people.changeConnection({ personId: baileyId, action: "block" });
  expect((await alex.people.connections()).blocked).toEqual([
    { id: baileyId, name: baileyId },
  ]);
  expect((await bailey.people.connections()).friends).toEqual([]);
  expect(await bailey.people.directory({ query: alexId })).toEqual([]);
  await alex.profile.update(publicProfile);
  await expect(request(bailey, alexId)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect(await alex.sidequest.resumeNegotiation({ id: plan.id })).toMatchObject(
    {
      status: "FAILED",
      failure: "CONTACT_PERMISSION_CHANGED",
    },
  );
  await alex.people.changeConnection({ personId: baileyId, action: "unblock" });
  expect((await alex.people.connections()).friends).toEqual([]);
  await request(bailey, alexId);
  await accept(alex, baileyId);
  await bailey.people.changeConnection({ personId: alexId, action: "remove" });
  expect((await alex.people.connections()).friends).toEqual([]);
  expect((await bailey.people.connections()).friends).toEqual([]);

  await request(bailey, caseyId);
  await casey.people.changeConnection({
    personId: baileyId,
    action: "decline",
  });
  expect((await bailey.people.connections()).outgoing).toEqual([]);
  await request(bailey, caseyId);
  await bailey.people.changeConnection({ personId: caseyId, action: "cancel" });
  expect((await casey.people.connections()).incoming).toEqual([]);
});
it("derives ownership from session, ignoring an injected client userId", async () => {
  const a = caller(syntheticIds[0]),
    b = caller(syntheticIds[1]);
  const quest = await a.sidequest.create({
    intent: "Synthetic weekend",
    requestId: randomUUID(),
    constraints: {},
    userId: syntheticIds[1],
  } as Parameters<typeof a.sidequest.create>[0]);
  expect(quest.ownerId).toBe(syntheticIds[0]);
  await expect(b.sidequest.get({ id: quest.id })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});
it("makes negotiation transcripts available only to authorized participants", async () => {
  const a = caller(syntheticIds[0]),
    outsider = caller(syntheticIds[7]);
  const quest = await a.sidequest.create({
    intent: "Synthetic weekend",
    requestId: randomUUID(),
    constraints: {},
  });
  const n = await a.sidequest.startNegotiation({
    sidequestId: quest.id,
    candidateIds: [syntheticIds[1]!, syntheticIds[2]!],
  });
  await expect(
    outsider.sidequest.getMessages({ id: n.id, afterTurn: -1 }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    outsider.sidequest.getNegotiation({ id: n.id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  const visible = await caller(syntheticIds[1]).sidequest.getNegotiation({
    id: n.id,
  });
  expect(visible.participants).toContain(syntheticIds[1]);
  expect(visible).not.toHaveProperty("constraints");
  expect(visible).not.toHaveProperty("pendingAction");
  expect(n).not.toHaveProperty("constraints");
});
it("isolates memory edit/delete operations across sessions", async () => {
  const own = await caller(syntheticIds[0]).memory.list();
  const memory = own[0]!;
  await expect(
    caller(syntheticIds[1]).memory.update({
      id: memory.id,
      content: "Malicious edit",
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    caller(syntheticIds[1]).memory.delete({
      id: memory.id,
      deleteSource: false,
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
it("persists onboarding choices, source messages and dated availability idempotently", async () => {
  const { user, userMemories, availability, scoutMessages } =
    await import("../src/server/db/schema");
  const { eq } = await import("drizzle-orm");
  const id = `onboarding-${randomUUID()}`;
  await f.db.insert(user).values({
    id,
    name: "Synthetic onboarding user",
    email: `${id}@example.invalid`,
  });
  const api = caller(id),
    input = {
      requestId: randomUUID(),
      interests: ["Games", "Music"],
      socialStyle: "Small groups",
      budget: "Under ₩10,000",
      optIn: true,
      windows: [
        {
          start: new Date("2099-01-03T09:00:00Z"),
          end: new Date("2099-01-03T12:00:00Z"),
        },
      ],
    };
  await api.profile.onboard(input);
  await api.profile.onboard(input);
  const profile = await api.profile.get();
  expect(profile.profile?.sharing).toBe(true);
  expect(profile.profile?.discoverable).toBe(true);
  expect(profile.profile?.openDiscovery).toBe(true);
  expect(
    await f.db.select().from(userMemories).where(eq(userMemories.userId, id)),
  ).toHaveLength(4);
  expect(
    await f.db.select().from(availability).where(eq(availability.userId, id)),
  ).toHaveLength(1);
  expect(
    await f.db.select().from(scoutMessages).where(eq(scoutMessages.userId, id)),
  ).toHaveLength(1);
  expect(profile.profile?.constraints.maxCost).toBeUndefined();
  await api.profile.onboard({
    ...input,
    requestId: randomUUID(),
    openDiscovery: false,
  });
  expect((await api.profile.get()).profile).toMatchObject({
    discoverable: true,
    sharing: true,
    openDiscovery: false,
  });
  await api.profile.onboard({ ...input, requestId: randomUUID() });
  expect((await api.profile.get()).profile?.openDiscovery).toBe(false);
});
it("exposes only permitted public people and strips private negotiation state from lists", async () => {
  const api = caller(syntheticIds[0]);
  const people = await api.people.list();
  expect(people.length).toBeGreaterThan(0);
  for (const person of people)
    expect(Object.keys(person).sort()).toEqual(["id", "name"]);
  const rows = await api.sidequest.list();
  for (const row of rows) {
    if (row.negotiation) {
      expect(row.negotiation).not.toHaveProperty("constraints");
      expect(row.negotiation).not.toHaveProperty("pendingAction");
      expect(row.negotiation).not.toHaveProperty("leaseOwner");
    }
  }
});

it("matches strangers across circles only when both opt in", async () => {
  const [hostId, guestId, privateId] = syntheticIds;
  const host = caller(hostId);
  const guest = caller(guestId);
  const restricted = caller(privateId);
  const preferences = {
    discoverable: true,
    sharing: true,
    blockedUsers: [],
    constraints: {},
  };
  await host.profile.update({
    ...preferences,
    circle: "host-circle",
    openDiscovery: true,
  });
  await guest.profile.update({
    ...preferences,
    circle: "guest-circle",
    openDiscovery: true,
  });
  await restricted.profile.update({ ...preferences, circle: "private-circle" });

  expect(await host.people.list()).toEqual([
    { id: guestId, name: "Synthetic Scout User 2" },
  ]);
  expect(await restricted.people.list()).toEqual([]);
  await guest.profile.update({
    ...preferences,
    circle: "guest-circle",
    blockedUsers: [hostId!],
  });
  expect(await host.people.list()).toEqual([]);
  await guest.profile.update({ ...preferences, circle: "guest-circle" });
  const quest = await host.sidequest.create({
    requestId: randomUUID(),
    intent: "Find a board game meetup with one other person.",
    constraints: {},
  });
  await expect(
    host.sidequest.startNegotiation({
      sidequestId: quest.id,
      candidateIds: [privateId!],
    }),
  ).rejects.toThrow("Both people must opt into matching beyond their circle");
  const negotiation = await host.sidequest.startNegotiation({
    sidequestId: quest.id,
  });
  expect(
    (await guest.sidequest.getNegotiation({ id: negotiation.id })).participants,
  ).toEqual([hostId, guestId]);

  await guest.profile.update({
    ...preferences,
    circle: "guest-circle",
    openDiscovery: false,
  });
  expect(await host.people.list()).toEqual([]);
});

it("enforces supported group size and revision limits through the tRPC router", async () => {
  const { user } = await import("../src/server/db/schema");
  const members = Array.from(
    { length: 6 },
    () => "group-boundary-" + randomUUID(),
  );
  await f.db
    .insert(user)
    .values(
      members.map((id) => ({ id, name: id, email: id + "@example.invalid" })),
    );
  for (const id of members)
    await caller(id).profile.update({
      discoverable: true,
      sharing: true,
      openDiscovery: false,
      circle: "group-boundary-test",
      constraints: {},
    });
  const [ownerId, ...peers] = members;
  const api = caller(ownerId);
  const start = async (candidateIds: string[]) => {
    const quest = await api.sidequest.create({
      intent: "Board games with our group",
      requestId: randomUUID(),
      constraints: {},
    });
    return api.sidequest.startNegotiation({
      sidequestId: quest.id,
      candidateIds,
    });
  };
  await expect(start([])).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(start([ownerId!])).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(start(peers.slice(0, 5))).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  for (const count of [2, 3, 4, 5]) {
    const negotiation = await start(peers.slice(0, count - 1));
    const details = await api.sidequest.getNegotiation({ id: negotiation.id });
    expect(details.status).toBe("DISCOVERING");
    expect(details.participants).toHaveLength(count);
    if (count < 5) continue;
    const revise = (instruction: string, constraints: object = {}) =>
      api.sidequest.requestRevision({
        negotiationId: negotiation.id,
        requestId: randomUUID(),
        instruction,
        constraints,
      });
    for (const instruction of ["", " \t\n　", "a".repeat(1001)])
      await expect(revise(instruction)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    for (const constraints of [
      { maxCost: -1 },
      { maxGroup: 6 },
      {
        windows: [
          { start: "2099-01-01T04:00:00Z", end: "2099-01-01T03:00:00Z" },
        ],
      },
    ])
      await expect(revise("Try 3 pm", constraints)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    expect(
      (await api.sidequest.getNegotiation({ id: negotiation.id })).status,
    ).toBe("DISCOVERING");
    await expect(revise("a".repeat(1000))).resolves.toMatchObject({
      status: "NEGOTIATING",
    });
    const multiline =
      "금요일 대신 토요일 🎲\nPlease keep it under ₩10,000 and indoors.";
    await revise(`  ${multiline}　`, { maxCost: 10000 });
    const updated = await api.sidequest.getNegotiation({ id: negotiation.id });
    expect(
      updated.events.find((event) => event.detail.instruction === multiline)
        ?.detail.constraints,
    ).toEqual({ maxCost: 10000 });
  }
});
