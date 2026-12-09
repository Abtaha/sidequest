import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { and, eq } from "drizzle-orm";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import * as schema from "../src/server/db/schema";
import { seed, syntheticIds } from "../src/server/sidequest/seed";
import { MemoryService } from "../src/server/sidequest/memory";
import { NegotiationService } from "../src/server/sidequest/negotiation";
import { EventAgent } from "../src/server/sidequest/events";
import { proposalHash } from "../src/server/sidequest/constraints";
import { QueueModel } from "./scripted-model";
import type { AgentAction } from "../src/server/sidequest/types";
it.skipIf(!process.env.NATIVE_TEST_DATABASE_URL)(
  "native PostgreSQL persists checkpoints and serializes concurrent approvals without duplicate confirmation",
  async () => {
    const url = process.env.NATIVE_TEST_DATABASE_URL!;
    const conn = postgres(url),
      db = drizzle(conn, { schema }),
      saver = PostgresSaver.fromConnString(url, {
        schema: "sidequest_test_checkpoints",
      });
    try {
      await seed(db);
      await saver.setup();
      const [a, b, c] = syntheticIds as [string, string, string];
      const model = new QueueModel([]),
        service = new NegotiationService(
          db,
          model,
          new MemoryService(db, model),
          undefined,
          saver,
        );
      const options = await new EventAgent(db, model).options(
        await service.participants([a, b, c], {}),
      );
      const plan = options[0]!.plan,
        hash = proposalHash(plan);
      const action = (
        type: AgentAction["type"],
        recipientId: string,
        content: string,
        extra: Partial<AgentAction> = {},
      ): AgentAction => ({
        type,
        recipientId,
        content,
        plan: null,
        proposalHash: null,
        ...extra,
      });
      model.replies.push(
        action("INQUIRY", b, "What would you like?"),
        action("PROPOSE", c, "Try this feasible activity", { plan }),
        action("ACCEPT", a, "Works for C", { proposalHash: hash }),
        action("ACCEPT", b, "Works for A", { proposalHash: hash }),
        action("ACCEPT", c, "Works for B", { proposalHash: hash }),
      );
      const quest = await service.create(a, {
        requestId: randomUUID(),
        intent: "Synthetic native PostgreSQL integration test",
        constraints: {},
      });
      const n = await service.start(a, quest.id, [b, c]);
      const agreed = await service.run(a, n.id);
      expect(agreed.status).toBe("AWAITING_APPROVAL");
      const checkpoint = await saver.getTuple({
        configurable: { thread_id: `negotiation:${n.id}` },
      });
      expect(checkpoint?.checkpoint.channel_values.negotiationId).toBe(n.id);
      const restartedSaver = PostgresSaver.fromConnString(url, {
        schema: "sidequest_test_checkpoints",
      });
      try {
        expect(
          (
            await restartedSaver.getTuple({
              configurable: { thread_id: `negotiation:${n.id}` },
            })
          )?.checkpoint.id,
        ).toBe(checkpoint?.checkpoint.id);
      } finally {
        await restartedSaver.end();
      }
      const input = {
        negotiationId: n.id,
        proposalId: agreed.activeProposalId!,
        hash,
        approved: true,
      };
      await Promise.all(
        [a, b, c, a, b, c].map((userId) => service.approve(userId, input)),
      );
      expect((await service.load(n.id)).n.status).toBe("CONFIRMED");
      expect(
        await db
          .select()
          .from(schema.approvals)
          .where(eq(schema.approvals.proposalId, input.proposalId)),
      ).toHaveLength(3);
      const events = await db
        .select()
        .from(schema.negotiationEvents)
        .where(
          and(
            eq(schema.negotiationEvents.negotiationId, n.id),
            eq(schema.negotiationEvents.type, "HUMAN_APPROVED"),
          ),
        );
      expect(
        events.filter((event) => event.detail.status === "CONFIRMED"),
      ).toHaveLength(1);
      const turns = await db
        .select()
        .from(schema.agentMessages)
        .where(eq(schema.agentMessages.conversationId, n.conversationId));
      expect(turns).toHaveLength(5);
    } finally {
      await saver.end();
      await conn.end();
    }
  },
);

it.skipIf(!process.env.NATIVE_TEST_DATABASE_URL)(
  "serializes simultaneous revisions and approve-vs-revise for groups of three, four, and five",
  async () => {
    const conn = postgres(process.env.NATIVE_TEST_DATABASE_URL!);
    const db = drizzle(conn, { schema });
    const model = new QueueModel([]);
    const service = new NegotiationService(
      db,
      model,
      new MemoryService(db, model),
    );
    try {
      const ids = Array.from({ length: 5 }, () => "group-race-" + randomUUID());
      const circle = randomUUID();
      const start = new Date("2099-02-07T05:00:00Z");
      const end = new Date("2099-02-07T13:00:00Z");
      await db
        .insert(schema.user)
        .values(
          ids.map((id) => ({ id, name: id, email: id + "@example.invalid" })),
        );
      await db.insert(schema.profiles).values(
        ids.map((userId) => ({
          userId,
          circle,
          sharing: true,
          discoverable: true,
        })),
      );
      await db
        .insert(schema.availability)
        .values(ids.map((userId) => ({ userId, start, end })));
      const [activity] = await db
        .insert(schema.activities)
        .values({
          title: "Synthetic concurrency meetup",
          location: "Fixture room",
          description: "Synthetic fixture",
          category: "GAMES",
          cost: 0,
          capacity: 5,
          synthetic: true,
          start,
          end,
        })
        .returning();
      const [owner, editor, competitor] = ids as [
        string,
        string,
        string,
        ...string[],
      ];
      for (const count of [3, 4, 5]) {
        const group = ids.slice(0, count);
        const holdout = group.at(-1)!;
        const quest = await service.create(owner, {
          requestId: randomUUID(),
          intent: "Play a board game",
          constraints: { minGroup: count, maxGroup: count },
        });
        const negotiation = await service.start(
          owner,
          quest.id,
          group.slice(1),
        );
        const id = negotiation.id;
        const eventAgent = new EventAgent(db, model);
        const options = await eventAgent.options(
          await service.participants(group, {}),
          {},
          true,
          activity!.id,
        );
        expect(options).not.toHaveLength(0);
        const initial = options[0]!.plan;
        const agree = async (index: number) => {
          const shift = index * 30 * 60_000;
          const plan = {
            ...initial,
            start: new Date(Date.parse(initial.start) + shift).toISOString(),
            end: new Date(Date.parse(initial.end) + shift).toISOString(),
          };
          const hash = proposalHash(plan);
          const commit = async (actor: string, action: AgentAction) => {
            const { n } = await service.load(id);
            await service.execute(id, { actor, turn: n.turn, action });
          };
          await commit(owner, {
            type: "PROPOSE",
            recipientId: editor,
            content: "Try this slot",
            plan,
            proposalHash: null,
          });
          for (const participant of group)
            await commit(participant, {
              type: "ACCEPT",
              recipientId: participant === owner ? editor : owner,
              content: "This slot fits",
              plan: null,
              proposalHash: hash,
            });
          const state = (await service.load(id)).n;
          expect(state.status).toBe("AWAITING_APPROVAL");
          return {
            negotiationId: id,
            proposalId: state.activeProposalId!,
            hash,
            approved: true,
          };
        };
        const first = await agree(0);
        await Promise.all(
          group
            .slice(0, -1)
            .map((participant) => service.approve(participant, first)),
        );
        expect((await service.load(id)).n.status).toBe("AWAITING_APPROVAL");
        const expectedTurn = (await service.load(id)).n.turn;
        const request = {
          negotiationId: id,
          expectedTurn,
          instruction: "Please change the time",
          constraints: {},
          requestId: randomUUID(),
        };
        const alternate = {
          ...request,
          instruction: "Please find a different activity",
          requestId: randomUUID(),
        };
        const actions = [
          () => service.revise(editor, request),
          () => service.revise(competitor, alternate),
          () => service.approve(holdout, first),
        ];
        const shift = count % actions.length;
        const outcomes = await Promise.allSettled(
          [...actions.slice(shift), ...actions.slice(0, shift)].map((action) =>
            action(),
          ),
        );
        expect(
          outcomes.filter((outcome) => outcome.status === "rejected").length,
        ).toBeGreaterThanOrEqual(1);
        const restarted = (await service.load(id)).n;
        expect(restarted).toMatchObject({
          status: "NEGOTIATING",
          activeProposalId: null,
          turn: expectedTurn + 1,
        });
        const audit = () =>
          db
            .select()
            .from(schema.negotiationEvents)
            .where(eq(schema.negotiationEvents.negotiationId, id));
        const firstRevision = (await audit()).filter(
          (event) => event.type === "REVISION_REQUESTED",
        );
        expect(firstRevision).toHaveLength(1);
        expect([editor, competitor]).toContain(firstRevision[0]!.detail.userId);
        expect(
          await db
            .select()
            .from(schema.approvals)
            .where(eq(schema.approvals.proposalId, first.proposalId)),
        ).toHaveLength(0);
        const second = await agree(1);
        await expect(service.approve(holdout, first)).rejects.toMatchObject({
          code: "CONFLICT",
        });
        await Promise.all(
          [...group, ...group.slice().reverse()].map((participant) =>
            service.approve(participant, second),
          ),
        );
        expect((await service.load(id)).n.status).toBe("CONFIRMED");
        expect(
          await db
            .select()
            .from(schema.approvals)
            .where(eq(schema.approvals.proposalId, second.proposalId)),
        ).toHaveLength(count);
        const confirmations = (await audit()).filter(
          (event) =>
            event.type === "HUMAN_APPROVED" &&
            event.detail.status === "CONFIRMED",
        );
        expect(
          confirmations.filter((event) => event.detail.version === 2),
        ).toHaveLength(1);
        expect(
          confirmations.filter((event) => event.detail.version === 1).length,
        ).toBeLessThanOrEqual(1);
        const winningEditor = firstRevision[0]!.detail.userId;
        const differentEditor = winningEditor === editor ? competitor : editor;
        await service.revise(differentEditor, {
          ...request,
          requestId: randomUUID(),
          expectedTurn: (await service.load(id)).n.turn,
        });
        const third = await agree(2);
        expect(third.proposalId).not.toBe(second.proposalId);
        expect((await service.load(id)).n.status).toBe("AWAITING_APPROVAL");
        expect(
          await db
            .select()
            .from(schema.approvals)
            .where(eq(schema.approvals.proposalId, third.proposalId)),
        ).toHaveLength(0);
      }
    } finally {
      await conn.end();
    }
  },
);
