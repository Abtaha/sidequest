import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  and,
  eq,
  desc,
  or,
  sql,
  gt,
  inArray,
  gte,
  ne,
  isNull,
} from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, protectedProcedure } from "../trpc";
import * as s from "@/server/db/schema";
import { services } from "@/server/sidequest/services";
import { constraintsSchema, DomainError } from "@/server/sidequest/types";
import { checkContacts } from "@/server/sidequest/constraints";
import { discoveryScope } from "@/server/sidequest/discovery";
import { lock } from "@/server/sidequest/storage";
import { activityLabels } from "@/server/sidequest/activity-labels";
import { nearbyResultsSchema } from "@/server/sidequest/nearby-events";
import {
  activeStudy,
  publishNegotiation,
  publishParticipant,
  studyRunCode,
} from "@/server/sidequest/study-analytics";
import {
  applyProfilePrivacy,
  changeFriendship,
  connections,
  friendActions,
  friendDirectory,
} from "@/server/sidequest/friends";
import { weeklyAvailabilitySchema } from "@/lib/weekly-availability";

// Domain errors carry public-safe messages. Database/provider details never reach clients.
const p = protectedProcedure.use(async ({ next }) => {
  const result = await next();
  if (!result.ok) {
    const cause = result.error.cause;
    if (cause instanceof DomainError)
      throw new TRPCError({ code: cause.code, message: cause.message });
    if (result.error.code === "INTERNAL_SERVER_ERROR")
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Request failed; retry or check server configuration",
      });
  }
  return result;
});
const idInput = z.object({ id: z.string().uuid() });
export const scoutRouter = createTRPCRouter({
  sendMessage: p
    .input(
      z.object({
        conversationId: z.string().uuid().optional(),
        revisionNegotiationId: z.string().uuid().optional(),
        requestId: z.string().uuid(),
        content: z.string().min(1).max(6000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const result = await services().scout.send(userId, input);
      publishParticipant(
        userId,
        "scout message completed",
        {
          outcome: result.revisedNegotiationId
            ? "revision"
            : result.planningQuestId
              ? "planning"
              : "chat",
        },
        result.message.id,
        result.message.createdAt,
      );
      if (result.revisedNegotiationId)
        publishNegotiation(ctx.db, result.revisedNegotiationId);
      return result;
    }),
  listConversations: p.query(({ ctx }) =>
    ctx.db
      .select()
      .from(s.scoutConversations)
      .where(eq(s.scoutConversations.userId, ctx.session.user.id))
      .orderBy(desc(s.scoutConversations.createdAt))
      .limit(100),
  ),
  getConversation: p.input(idInput).query(async ({ ctx, input }) => {
    const [conversation] = await ctx.db
      .select()
      .from(s.scoutConversations)
      .where(
        and(
          eq(s.scoutConversations.id, input.id),
          eq(s.scoutConversations.userId, ctx.session.user.id),
        ),
      );
    if (!conversation)
      throw new DomainError("NOT_FOUND", "Conversation not found");
    const messages = await ctx.db
      .select()
      .from(s.scoutMessages)
      .where(
        and(
          eq(s.scoutMessages.conversationId, input.id),
          eq(s.scoutMessages.userId, ctx.session.user.id),
        ),
      )
      .orderBy(desc(s.scoutMessages.createdAt))
      .limit(100);
    return { conversation, messages: messages.reverse() };
  }),
  deleteConversation: p.input(idInput).mutation(async ({ ctx, input }) => {
    await ctx.db
      .delete(s.scoutConversations)
      .where(
        and(
          eq(s.scoutConversations.id, input.id),
          eq(s.scoutConversations.userId, ctx.session.user.id),
        ),
      );
    return { deleted: true };
  }),
});
const memoryFilter = z
  .object({
    query: z.string().max(500).optional(),
    categories: z.array(z.enum(s.memoryCategory.enumValues)).optional(),
    scopes: z.array(z.enum(s.memoryScope.enumValues)).optional(),
    conversationId: z.string().uuid().optional(),
    since: z.date().optional(),
    limit: z.number().int().min(1).max(30).default(12),
  })
  .default({});
export const memoryRouter = createTRPCRouter({
  list: p
    .input(
      z
        .object({
          afterId: z.string().uuid().optional(),
          limit: z.number().int().min(1).max(100).default(30),
          categories: z.array(z.enum(s.memoryCategory.enumValues)).optional(),
          scopes: z.array(z.enum(s.memoryScope.enumValues)).optional(),
        })
        .default({}),
    )
    .query(({ ctx, input }) =>
      services().memory.list(ctx.session.user.id, input),
    ),
  search: p
    .input(memoryFilter)
    .query(({ ctx, input }) =>
      services().memory.retrieve(ctx.session.user.id, input),
    ),
  update: p
    .input(
      z.object({
        id: z.string().uuid(),
        content: z.string().min(1).max(500),
        constraints: constraintsSchema.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      services().memory.update(
        ctx.session.user.id,
        input.id,
        input.content,
        input.constraints,
      ),
    ),
  delete: p
    .input(
      z.object({
        id: z.string().uuid(),
        deleteSource: z.boolean().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await services().memory.delete(
        ctx.session.user.id,
        input.id,
        input.deleteSource,
      );
      return { deleted: true };
    }),
});
export const profileRouter = createTRPCRouter({
  onboard: p
    .input(
      z
        .object({
          requestId: z.string().uuid(),
          interests: z.array(z.string().min(1).max(80)).min(2).max(12),
          socialStyle: z.string().max(80),
          budget: z.string().max(80),
          optIn: z.boolean(),
          openDiscovery: z.boolean().optional(),
          weeklyAvailability: weeklyAvailabilitySchema.optional(),
          windows: z
            .array(
              z
                .object({ start: z.date(), end: z.date() })
                .refine((w) => w.end > w.start, "Invalid availability"),
            )
            .max(30),
        })
        .refine(
          (input) =>
            Boolean(input.windows.length || input.weeklyAvailability?.length),
          "Choose at least one availability window",
        ),
    )
    .mutation(({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        const userId = ctx.session.user.id;
        await lock(tx, `profile:${userId}`);
        await lock(tx, `memory:${userId}`);
        const [prior] = await tx
          .select({ id: s.scoutMessages.id })
          .from(s.scoutMessages)
          .where(
            and(
              eq(s.scoutMessages.userId, userId),
              eq(s.scoutMessages.requestId, input.requestId),
              eq(s.scoutMessages.role, "user"),
            ),
          );
        if (prior) return { saved: true };
        await tx
          .insert(s.profiles)
          .values({
            userId,
            discoverable: input.optIn,
            sharing: input.optIn,
            openDiscovery: input.openDiscovery,
            weeklyAvailability: input.weeklyAvailability,
          })
          .onConflictDoUpdate({
            target: s.profiles.userId,
            set: {
              discoverable: input.optIn,
              sharing: input.optIn,
              openDiscovery: input.openDiscovery,
              weeklyAvailability: input.weeklyAvailability,
              updatedAt: new Date(),
            },
          });
        await applyProfilePrivacy(tx, userId, input.optIn);
        await tx
          .delete(s.availability)
          .where(eq(s.availability.userId, userId));
        if (input.windows.length)
          await tx
            .insert(s.availability)
            .values(input.windows.map((w) => ({ userId, ...w })));
        const [conversation] = await tx
          .insert(s.scoutConversations)
          .values({ userId })
          .returning();
        const content = `My interests: ${input.interests.join(", ")}. Social preference: ${input.socialStyle}. Usual budget preference: ${input.budget}.`;
        const [source] = await tx
          .insert(s.scoutMessages)
          .values({
            userId,
            conversationId: conversation!.id,
            role: "user",
            content,
            requestId: input.requestId,
            status: "COMPLETE",
          })
          .returning();
        const choices = [
          ...input.interests.map((interest) => ({
            key: `interest:${interest.toLowerCase()}`,
            category: "INTEREST" as const,
            content: `Enjoys ${interest}`,
          })),
          {
            key: "social:group-preference",
            category: "SOCIAL_PREFERENCE" as const,
            content: `Preferred group size: ${input.socialStyle}`,
          },
          {
            key: "budget:preference",
            category: "PREFERENCE" as const,
            content: `Usual budget preference: ${input.budget}`,
          },
        ];
        for (const choice of choices) {
          await tx
            .update(s.userMemories)
            .set({ status: "SUPERSEDED", updatedAt: new Date() })
            .where(
              and(
                eq(s.userMemories.userId, userId),
                eq(s.userMemories.key, choice.key),
                eq(s.userMemories.status, "ACTIVE"),
              ),
            );
          const [memory] = await tx
            .insert(s.userMemories)
            .values({
              userId,
              ...choice,
              scope: "PERSISTENT",
              confidence: 100,
              explicit: true,
              sourceMessageId: source!.id,
              conversationId: conversation!.id,
            })
            .returning();
          await tx.insert(s.memoryRevisions).values({
            userId,
            memoryId: memory!.id,
            reason: "USER_ONBOARDING",
          });
        }
        return { saved: true };
      }),
    ),
  get: p.query(async ({ ctx }) => {
    const [profile] = await ctx.db
      .select()
      .from(s.profiles)
      .where(eq(s.profiles.userId, ctx.session.user.id));
    const availability = await ctx.db
      .select()
      .from(s.availability)
      .where(eq(s.availability.userId, ctx.session.user.id));
    return { profile: profile ?? null, availability };
  }),
  update: p
    .input(
      z.object({
        discoverable: z.boolean(),
        openDiscovery: z.boolean().optional(),
        sharing: z.boolean(),
        circle: z.string().min(1).max(80),
        blockedUsers: z.array(z.string().min(1).max(100)).max(100).optional(),
        constraints: constraintsSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const tracking = Boolean(activeStudy());
      const { profile, privacyChanged } = await ctx.db.transaction(
        async (tx) => {
          await lock(tx, `profile:${userId}`);
          const [previous] = tracking
            ? await tx
                .select({ discoverable: s.profiles.discoverable })
                .from(s.profiles)
                .where(eq(s.profiles.userId, userId))
            : [];
          const [profile] = await tx
            .insert(s.profiles)
            .values({ userId: ctx.session.user.id, ...input })
            .onConflictDoUpdate({
              target: s.profiles.userId,
              set: { ...input, updatedAt: new Date() },
            })
            .returning();
          await applyProfilePrivacy(
            tx,
            ctx.session.user.id,
            input.discoverable,
            input.blockedUsers,
          );
          return {
            profile: profile!,
            privacyChanged:
              previous !== undefined &&
              previous.discoverable !== input.discoverable,
          };
        },
      );
      if (privacyChanged)
        publishParticipant(
          userId,
          "profile privacy changed",
          { private_profile: !profile.discoverable },
          randomUUID(),
        );
      return profile;
    }),
  updateAvailability: p
    .input(
      z.object({
        weeklyAvailability: weeklyAvailabilitySchema.optional(),
        expectedWeeklyAvailability: weeklyAvailabilitySchema.optional(),
        windows: z
          .array(
            z
              .object({ start: z.date(), end: z.date() })
              .refine((w) => w.end > w.start, "End must follow start"),
          )
          .max(30)
          .optional(),
        expectedWindows: z
          .array(z.object({ start: z.date(), end: z.date() }))
          .max(30)
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        const userId = ctx.session.user.id;
        await lock(tx, `profile:${userId}`);
        const conflict = () =>
          new DomainError(
            "CONFLICT",
            "Your availability changed in another tab or in Scout chat. Reopen Settings to see the latest schedule.",
          );
        if (input.weeklyAvailability && input.expectedWeeklyAvailability) {
          const [current] = await tx
            .select({ weekly: s.profiles.weeklyAvailability })
            .from(s.profiles)
            .where(eq(s.profiles.userId, userId));
          if (
            !isDeepStrictEqual(
              current?.weekly,
              input.expectedWeeklyAvailability,
            )
          )
            throw conflict();
        }
        if (input.windows && input.expectedWindows) {
          const current = await tx
            .select({ start: s.availability.start, end: s.availability.end })
            .from(s.availability)
            .where(eq(s.availability.userId, userId));
          const sorted = (rows: typeof current) =>
            rows.map(({ start, end }) => `${+start}:${+end}`).sort();
          if (
            !isDeepStrictEqual(sorted(current), sorted(input.expectedWindows))
          )
            throw conflict();
        }
        if (input.weeklyAvailability)
          await tx
            .update(s.profiles)
            .set({
              weeklyAvailability: input.weeklyAvailability,
              updatedAt: new Date(),
            })
            .where(eq(s.profiles.userId, userId));
        if (input.windows) {
          await tx
            .delete(s.availability)
            .where(eq(s.availability.userId, userId));
          if (input.windows.length)
            await tx
              .insert(s.availability)
              .values(input.windows.map((w) => ({ userId, ...w })));
        }
        return { updated: true };
      }),
    ),
});

function publicState(n: typeof s.negotiations.$inferSelect) {
  return {
    id: n.id,
    conversationId: n.conversationId,
    status: n.status,
    turn: n.turn,
    round: n.round,
    calls: n.calls,
    activeProposalId: n.activeProposalId,
    failure: n.failure,
    updatedAt: n.updatedAt,
  };
}

function publicProposal(proposal: typeof s.proposals.$inferSelect) {
  return {
    ...proposal,
    activitySnapshot: {
      ...proposal.activitySnapshot,
      ...activityLabels(proposal.activitySnapshot),
    },
  };
}

const decision = z.object({
  negotiationId: z.string().uuid(),
  proposalId: z.string().uuid(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});
export const sidequestRouter = createTRPCRouter({
  create: p
    .input(
      z.object({
        intent: z.string().min(1).max(2000),
        requestId: z.string().uuid(),
        constraints: constraintsSchema.default({}),
      }),
    )
    .mutation(({ ctx, input }) =>
      services().negotiation.create(ctx.session.user.id, input),
    ),
  list: p.query(async ({ ctx }) => {
    const expired = await services().negotiation.expirePendingProposals(
      ctx.session.user.id,
    );
    for (const id of expired) publishNegotiation(ctx.db, id);
    const rows = await ctx.db
      .select({
        sidequest: s.sidequests,
        negotiation: s.negotiations,
        proposal: s.proposals,
        hasRevision: sql<boolean>`exists (
          select 1 from ${s.negotiationEvents}
          where ${s.negotiationEvents.negotiationId} = ${s.negotiations.id}
            and ${s.negotiationEvents.type} = 'REVISION_REQUESTED'
        )`,
      })
      .from(s.sidequests)
      .leftJoin(
        s.agentConversations,
        eq(s.agentConversations.sidequestId, s.sidequests.id),
      )
      .leftJoin(
        s.negotiations,
        eq(s.negotiations.conversationId, s.agentConversations.id),
      )
      .leftJoin(
        s.proposals,
        or(
          eq(s.proposals.id, s.negotiations.activeProposalId),
          and(
            isNull(s.negotiations.activeProposalId),
            eq(s.proposals.negotiationId, s.negotiations.id),
            eq(s.proposals.version, s.negotiations.round),
          ),
        ),
      )
      .where(
        or(
          eq(s.sidequests.ownerId, ctx.session.user.id),
          sql`${s.agentConversations.participants} @> ${JSON.stringify([ctx.session.user.id])}::jsonb`,
        ),
      )
      .orderBy(desc(s.sidequests.createdAt))
      .limit(100);
    return rows.map(({ sidequest, negotiation, proposal, hasRevision }) => ({
      sidequest,
      negotiation: negotiation ? publicState(negotiation) : null,
      proposal:
        proposal && negotiation?.activeProposalId
          ? publicProposal(proposal)
          : null,
      previousProposalTitle:
        proposal && !negotiation?.activeProposalId
          ? activityLabels(proposal.activitySnapshot).title
          : null,
      hasRevision,
    }));
  }),
  get: p.input(idInput).query(async ({ ctx, input }) => {
    const [quest] = await ctx.db
      .select()
      .from(s.sidequests)
      .where(eq(s.sidequests.id, input.id));
    if (!quest) throw new DomainError("NOT_FOUND", "SideQuest not found");
    if (quest.ownerId !== ctx.session.user.id) {
      const [conversation] = await ctx.db
        .select()
        .from(s.agentConversations)
        .where(eq(s.agentConversations.sidequestId, quest.id));
      if (!conversation?.participants.includes(ctx.session.user.id))
        throw new DomainError("NOT_FOUND", "SideQuest not found");
    }
    return quest;
  }),
  startNegotiation: p
    .input(
      z.object({
        sidequestId: z.string().uuid(),
        candidateIds: z
          .array(z.string().min(1).max(100))
          .min(1)
          .max(4)
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const result = await services().negotiation.start(
        ctx.session.user.id,
        input.sidequestId,
        input.candidateIds,
        activeStudy(),
      );
      publishNegotiation(ctx.db, result.id);
      return publicState(result);
    }),
  // Explicit resumable mutation. The UI starts it, then polls getNegotiation/getMessages.
  resumeNegotiation: p.input(idInput).mutation(async ({ ctx, input }) => {
    const result = await services().negotiation.run(
      ctx.session.user.id,
      input.id,
    );
    publishNegotiation(ctx.db, result.id);
    return publicState(result);
  }),
  getNegotiation: p.input(idInput).query(async ({ ctx, input }) => {
    const expired = await services().negotiation.expirePendingProposals(
      ctx.session.user.id,
      input.id,
    );
    const { n, conversation } = await services().negotiation.authorized(
      ctx.session.user.id,
      input.id,
    );
    if (expired.length || n.failure === "PROPOSAL_EXPIRED")
      publishNegotiation(ctx.db, n.id);
    const participants = await ctx.db
      .select({ id: s.user.id, name: s.user.name })
      .from(s.user)
      .where(inArray(s.user.id, conversation.participants));
    const proposals = await ctx.db
      .select()
      .from(s.proposals)
      .where(eq(s.proposals.negotiationId, n.id))
      .orderBy(desc(s.proposals.version));
    const approvals = n.activeProposalId
      ? await ctx.db
          .select()
          .from(s.approvals)
          .where(eq(s.approvals.proposalId, n.activeProposalId))
      : [];
    const events = await ctx.db
      .select({
        id: s.negotiationEvents.id,
        type: s.negotiationEvents.type,
        detail: s.negotiationEvents.detail,
        createdAt: s.negotiationEvents.createdAt,
        negotiationId: s.negotiationEvents.negotiationId,
      })
      .from(s.negotiationEvents)
      .where(eq(s.negotiationEvents.negotiationId, n.id))
      .orderBy(desc(s.negotiationEvents.createdAt))
      .limit(100);
    // Private per-user constraints and pending model actions are deliberately excluded.
    const study = activeStudy();
    return {
      id: n.id,
      status: n.status,
      turn: n.turn,
      round: n.round,
      calls: n.calls,
      reservedTokens: n.tokens,
      failure: n.failure,
      activeProposalId: n.activeProposalId,
      participants: conversation.participants,
      participantNames: participants,
      proposals: proposals.map(publicProposal),
      approvals,
      studyRunCode:
        study &&
        events.some(
          (event) => event.type === "STARTED" && event.detail.studyId === study,
        )
          ? studyRunCode(study, n.id)
          : undefined,
      nearby: (() => {
        const search = events.find((e) => e.type === "EVENT_OPTIONS");
        const result = search?.detail.result;
        if (!result || typeof result !== "object" || !("nearby" in result))
          return null;
        const nearby = nearbyResultsSchema.safeParse(result.nearby);
        if (!nearby.success) return null;
        const topics =
          "topics" in result
            ? z.array(z.string()).safeParse(result.topics)
            : null;
        return {
          ...nearby.data,
          topics: topics?.success ? topics.data : [],
          requestedBy:
            typeof search?.detail.actor === "string"
              ? search.detail.actor
              : null,
        };
      })(),
      events: events.filter(
        (e) =>
          (e.type !== "REVISION_REQUESTED" ||
            e.detail.userId === ctx.session.user.id) &&
          (e.type !== "HUMAN_INPUT_REQUESTED" ||
            e.detail.actor === ctx.session.user.id),
      ),
    };
  }),
  getMessages: p
    .input(
      z.object({
        id: z.string().uuid(),
        afterTurn: z.number().int().min(-1).default(-1),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { conversation } = await services().negotiation.authorized(
        ctx.session.user.id,
        input.id,
      );
      return ctx.db
        .select()
        .from(s.agentMessages)
        .where(
          and(
            eq(s.agentMessages.conversationId, conversation.id),
            gt(s.agentMessages.turn, input.afterTurn),
          ),
        )
        .orderBy(s.agentMessages.turn)
        .limit(100);
    }),
  approveProposal: p.input(decision).mutation(async ({ ctx, input }) => {
    const result = await services().negotiation.approve(ctx.session.user.id, {
      ...input,
      approved: true,
    });
    publishNegotiation(ctx.db, result.id);
    return publicState(result);
  }),
  rejectProposal: p.input(decision).mutation(async ({ ctx, input }) => {
    const result = await services().negotiation.approve(ctx.session.user.id, {
      ...input,
      approved: false,
    });
    publishNegotiation(ctx.db, result.id);
    return publicState(result);
  }),
  requestRevision: p
    .input(
      z.object({
        negotiationId: z.string().uuid(),
        instruction: z.string().max(1000).trim().min(1),
        constraints: constraintsSchema,
        requestId: z.string().uuid(),
        expectedTurn: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const result = await services().negotiation.revise(
        ctx.session.user.id,
        input,
      );
      publishNegotiation(ctx.db, result.id);
      return publicState(result);
    }),
});

export const activityRouter = createTRPCRouter({
  list: p.query(async ({ ctx }) => {
    const activities = await ctx.db
      .select()
      .from(s.activities)
      .where(gte(s.activities.end, new Date()))
      .orderBy(s.activities.start)
      .limit(100);
    return activities.map((activity) => ({
      ...activity,
      ...activityLabels(activity),
      description: activity.description.startsWith(
        "Synthetic demonstration option",
      )
        ? "A sample group activity for the SideQuest demo."
        : activity.description,
    }));
  }),
});
export const peopleRouter = createTRPCRouter({
  connections: p.query(({ ctx }) => connections(ctx.db, ctx.session.user.id)),
  directory: p
    .input(z.object({ query: z.string().trim().max(100).default("") }))
    .query(({ ctx, input }) =>
      friendDirectory(ctx.db, ctx.session.user.id, input.query),
    ),
  changeConnection: p
    .input(
      z.object({
        personId: z.string().min(1).max(100),
        action: z.enum(friendActions),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const changed = await changeFriendship(
        ctx.db,
        ctx.session.user.id,
        input.personId,
        input.action,
      );
      const names = {
        request: "friend request sent",
        accept: "friend request accepted",
        decline: "friend request declined",
        cancel: "friend request cancelled",
        remove: "friend removed",
        block: "person blocked",
        unblock: "person unblocked",
      } as const;
      if (changed)
        publishParticipant(
          ctx.session.user.id,
          names[input.action],
          {},
          randomUUID(),
        );
    }),
  list: p.query(async ({ ctx }) => {
    const [own] = await ctx.db
      .select()
      .from(s.profiles)
      .where(eq(s.profiles.userId, ctx.session.user.id));
    if (!own?.discoverable || !own.sharing) return [];
    const candidates = await ctx.db
      .select({
        id: s.user.id,
        name: s.user.name,
      })
      .from(s.profiles)
      .innerJoin(s.user, eq(s.user.id, s.profiles.userId))
      .where(
        and(
          eq(s.profiles.discoverable, true),
          eq(s.profiles.sharing, true),
          discoveryScope(own),
          ne(s.profiles.userId, own.userId),
        ),
      )
      .limit(100);
    if (!candidates.length) return [];
    const members = await services().negotiation.participants(
      [own.userId, ...candidates.map((person) => person.id)],
      {},
    );
    const byId = new Map(members.map((person) => [person.userId, person]));
    const visible: { id: string; name: string }[] = [];
    for (const candidate of candidates) {
      try {
        checkContacts([byId.get(own.userId)!, byId.get(candidate.id)!]);
        visible.push({ id: candidate.id, name: candidate.name });
      } catch {
        /* Bilateral exclusions also cover learned hard boundaries. */
      }
    }
    return visible;
  }),
});
