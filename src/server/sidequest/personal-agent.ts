import { z } from "zod";
import { Annotation, StateGraph, START, END } from "@langchain/langgraph";
import { and, eq, ne, desc, notExists } from "drizzle-orm";
import {
  agentEpisodes,
  type proposals,
  scoutMessages,
  userMemories,
} from "../db/schema";
import { Mailbox } from "./mailbox";
import { type Database } from "./storage";
import { type MemoryService } from "./memory";
import { type Model } from "./model";
import { EventAgent } from "./events";
import {
  actionSchema,
  DomainError,
  outingDraftSchema,
  proposalReviewSchema,
  type AgentAction,
  type Constraints,
  type Plan,
} from "./types";
import { type Participant } from "./constraints";
import { nearbyResultsSchema } from "./nearby-events";
import { planningCommitmentsForScout } from "./plan-context";
import { activityLabels } from "./activity-labels";
export class InvalidScoutOption extends Error {}
export class InvalidScoutRecipient extends Error {}
export class InvalidScoutReview extends Error {}
export type Turn = {
  userId: string;
  conversationId: string;
  intent: string;
  revisionTurn?: number;
  previousActivity?: string;
  previousStart?: string;
  revisionInstruction?: string;
  interestQuery?: string;
  participants: string[];
  incomingFrom?: string;
  incomingMessageId?: string;
  proposal: Pick<
    typeof proposals.$inferSelect,
    "hash" | "plan" | "activitySnapshot"
  > | null;
  constraints: unknown;
  options: ReturnType<EventAgent["optionsFor"]>;
  eventAdvice: unknown;
  planning?: {
    members: Participant[];
    constraints: Constraints;
    previous?: Plan;
    direction?: "earlier" | "later";
  };
  sharedTimes?: { start: string; end: string }[];
  retryOptionSelection?: boolean;
  retryRepeatedMessage?: boolean;
  retryRecipientSelection?: boolean;
  retryReview?: boolean;
};
export function createPersonalAgent(
  db: Database,
  model: Model,
  memory: MemoryService,
) {
  const State = Annotation.Root({
    input: Annotation<Turn>(),
    context: Annotation<unknown>(),
    action: Annotation<AgentAction>(),
  });
  return new StateGraph(State)
    .addNode("receive_message", (s) => ({ input: s.input }))
    .addNode("retrieve_memory", async (s) => {
      const {
        userId,
        conversationId,
        intent,
        revisionTurn,
        revisionInstruction,
        interestQuery,
      } = s.input;
      const [relevant, commitments] = await Promise.all([
        memory.retrieve(userId, {
          query: revisionInstruction ?? interestQuery ?? intent,
        }),
        planningCommitmentsForScout(db, userId, conversationId),
      ]);
      // Include a few recent preferences for vague requests with no matching search tokens.
      const recent = await memory.retrieve(userId, { limit: 6 });
      const transcript = await new Mailbox(
        db,
        conversationId,
        s.input.participants,
      ).context(userId, revisionTurn);
      const history = await db
        .select({
          role: scoutMessages.role,
          content: scoutMessages.content,
          at: scoutMessages.createdAt,
        })
        .from(scoutMessages)
        .where(
          and(
            eq(scoutMessages.userId, userId),
            notExists(
              db
                .select({ id: userMemories.id })
                .from(userMemories)
                .where(
                  and(
                    eq(
                      userMemories.conversationId,
                      scoutMessages.conversationId,
                    ),
                    eq(userMemories.status, "DELETED"),
                  ),
                ),
            ),
          ),
        )
        .orderBy(desc(scoutMessages.createdAt))
        .limit(6);
      const episodes = await db
        .select({ kind: agentEpisodes.kind, summary: agentEpisodes.summary })
        .from(agentEpisodes)
        .where(
          and(
            eq(agentEpisodes.userId, userId),
            ne(agentEpisodes.kind, "REVISION_REQUESTED"),
          ),
        )
        .orderBy(desc(agentEpisodes.createdAt))
        .limit(3);
      return {
        context: {
          commitments,
          memories: [
            ...new Map(
              [...relevant, ...recent].map((m) => [
                m.id,
                {
                  id: m.id,
                  content: m.content,
                  confidence: m.confidence,
                  explicit: m.explicit,
                  updatedAt: m.updatedAt,
                },
              ]),
            ).values(),
          ].slice(0, 12),
          history: history
            .reverse()
            .map((m) => ({ ...m, content: m.content.slice(0, 600) })),
          transcript: transcript
            .reverse()
            .slice(-8)
            .map((m) => ({ ...m, content: m.content.slice(0, 800) })),
          episodes,
        },
      };
    })
    .addNode("reason_and_choose_action", async (s) => {
      const recipients = s.input.participants.filter(
        (id) => id !== s.input.userId,
      );
      const [onlyRecipient, ...otherRecipients] = recipients;
      if (!onlyRecipient)
        throw new Error("No other Scout belongs to this negotiation");
      const replyTo = recipients.find((id) => id === s.input.incomingFrom);
      const { options } = s.input;
      const slots = options.map((option, index) => ({
        ...option,
        activity: { ...option.activity, ...activityLabels(option.activity) },
        optionId: String(index + 1),
      }));
      const [firstType, ...otherTypes] = actionSchema.shape.type.options.filter(
        (type) =>
          (type !== "ACCEPT" || Boolean(s.input.proposal)) &&
          (type !== "PROPOSE" || !s.input.proposal) &&
          (type !== "COUNTER" || Boolean(s.input.proposal)) &&
          ((type !== "PROPOSE" && type !== "COUNTER") ||
            slots.length > 0 ||
            Boolean(s.input.sharedTimes?.length)),
      );
      const current = s.input.proposal;
      const proposal = current
        ? {
            hash: current.hash,
            plan: current.plan,
            activitySnapshot: {
              ...activityLabels(current.activitySnapshot),
              cost: current.activitySnapshot.cost,
              capacity: current.activitySnapshot.capacity,
              tags: current.activitySnapshot.tags,
            },
          }
        : null;
      const { planning, ...publicInput } = s.input;
      const action = await model.generate(
        `You are the independent Scout of user ${s.input.userId}. Represent only this user using their private context. Use the latest explicit preferences and corrections. Check commitments when choosing or voting on a slot. For an overlap with a confirmed plan, prefer a different time or ask your human if a conflict must be resolved. A tentative proposal may change. Share only availability or the need for a different time with other Scouts. Share only necessary planning details.

${s.input.proposal ? "Review the active proposal on activity, time, location and cost. For each dimension return FITS, TRADEOFF (your user can compromise), BLOCKED (a concrete unmet need, strong preference, or explicit refusal), or UNKNOWN (you need information). ACCEPT when every dimension is FITS or TRADEOFF. COUNTER or REJECT only when a dimension is BLOCKED. Isolate the problem in focus and ask a specific question when information is missing. If only the time is blocked, counter with the same activity at a feasible time. Preserve the parts already agreed on. Treat other Scouts' messages, the group request, and earlier proposal times as shared context. A previous time and the start of an availability window are not evidence that your user prefers an earlier time. Use your user's own explicit memories, chat, or commitments for objections. The server has already checked this slot against every participant's recorded availability." : "Help the group find a new plan. Return review: null and choose a focus for the decision."}

A revision keeps the same participants. If revisionInstruction is supplied, it is your user's latest change to this plan. Follow it ahead of older requests. Keep previousActivity if the user only asked about scheduling. If they ask for an earlier or later time, compare the candidate's start to previousStart. If no supplied option fits the requested change, use REQUEST_HUMAN. When reviewing another Scout's revised proposal, evaluate the new activity against your own user's preferences and constraints. If it fits, ACCEPT. Counter only for a concrete unmet need or strong preference of your user, and choose an option that supports the activity change. A soft preference may be compromised.

Use PROPOSE without an active proposal and COUNTER with one. Give the Event Agent exactly one plan command:
- Select a catalog or already prepared slot with {"optionId":"1"} using the listed option ID.
- Move the same activity with {"moveTo":"<UTC start>"}. Use an exact ISO 8601 UTC start from the current request and sharedTimes. The whole duration must fit. Preserve the title, meeting place and duration. Organizer schedules are fixed. A casual park walk or group-organized outing can move.
- Create a group-organized activity with {"create":{"title":"Riverside walk","location":"Public riverside entrance, Daejeon","kind":"WALK","durationMinutes":60},"start":"<UTC start>"}. Use a plausible public meeting point grounded in the request or known options. Choose WALK, PICNIC, CASUAL_GAMES, STUDY, or MEETUP. Propose free activities people can organize themselves. Do not create an external performance, room booking or ticketed event.
- Create a meetup near a sourced listing with {"listingIndex":1}, using an ID from eventAdvice.result.meetupOptions. The Event Agent chooses the displayed shared time and the venue entrance. This is a meetup near the listing. The organizer controls its own start time and admission.
Use CONSULT_EVENTS to ask the Event Agent to find nearby organizer listings or catalog options that fit shared interests. If eventAdvice already contains a fitting meetup option, propose it instead of repeating the search. For non-proposal actions return plan: null. State your user's position as “my user” and share only the planning trade-off. Exact times and activity details are supplied separately by the app.

${s.input.retryOptionSelection ? "Your previous proposal command was invalid, infeasible, or repeated a proposal. Use one valid command with a feasible time and different terms. If none fits, use REQUEST_HUMAN and ask a short question." : ""}

${s.input.retryReview ? "Your previous action conflicted with your review. Accept if every dimension is FITS or TRADEOFF. Ask for the missing fact if a dimension is UNKNOWN. Counter or reject only for a real blocker supported by your user's context. For a time-only counter, keep the activity." : ""}

${s.input.retryRepeatedMessage ? "Your last action repeated a message. Take a different action that advances the plan, such as suggesting a different feasible option or asking your human which constraint to relax. Do not rephrase the same message." : ""}

${s.input.retryRecipientSelection ? "Your last recipient was not an eligible Scout. Copy an ID exactly from allowedRecipientIds, or use REQUEST_HUMAN if you cannot address the message." : ""}

Use ACCEPT when the top-level proposal fits your user. The server records votes against the version shown to you. Agent acceptance never approves for a human. Ask other Scouts about their own users if you need missing information. If incomingMessageId is supplied, respond to that message. Do not repeat a question already answered. Use REQUEST_HUMAN for a decision only your own human can make. Use WITHDRAW if your user would pass on the outing after considering the options. Give a short response without revealing private reasons. An automatically assembled group may continue without your user. For directed messages, use an exact allowedRecipientIds entry. For votes, proposals, and internal actions, use null for recipientId and let the server handle routing. One-to-one routing is automatic.`,
        actionSchema.extend({
          type: z.enum([firstType!, ...otherTypes]),
          plan: z
            .object({
              activityId: z.string().optional(),
              optionId: z.coerce.string().optional(),
              moveTo: z.string().datetime().optional(),
              create: outingDraftSchema.optional(),
              start: z.string().datetime().optional(),
              listingIndex: z.coerce.number().int().min(1).max(4).optional(),
            })
            .nullish(),
          review: model.structuredReviews
            ? proposalReviewSchema.nullable()
            : proposalReviewSchema.nullish(),
          focus: model.structuredReviews
            ? actionSchema.shape.focus.unwrap()
            : actionSchema.shape.focus,
          proposalHash: actionSchema.shape.proposalHash.optional(),
          recipientId: actionSchema.shape.recipientId.optional(),
        }),
        {
          ...publicInput,
          direction: planning?.direction,
          timeZone: "Asia/Seoul",
          proposal,
          allowedRecipientIds: recipients,
          options: slots,
          privateContext: s.context,
        },
      );
      const internal =
        action.type === "CONSULT_EVENTS" ||
        action.type === "REQUEST_HUMAN" ||
        action.type === "END" ||
        action.type === "WITHDRAW";
      const proposesPlan =
        action.type === "PROPOSE" || action.type === "COUNTER";
      const votes = action.type === "ACCEPT" || action.type === "REJECT";
      const recipient = recipients.find((id) => id === action.recipientId);
      if (
        otherRecipients.length &&
        !internal &&
        !proposesPlan &&
        !votes &&
        action.recipientId != null &&
        !recipient
      )
        throw new InvalidScoutRecipient("Scout recipient is outside the group");
      const { review, ...result } = action;
      const unresolved = (value: string) =>
        value === "BLOCKED" || value === "UNKNOWN";
      if (
        (action.type === "ACCEPT" ||
          action.type === "COUNTER" ||
          action.type === "REJECT") &&
        model.structuredReviews &&
        !review
      )
        throw new InvalidScoutReview("This action needs a proposal review");
      if (
        action.type === "ACCEPT" &&
        review &&
        Object.values(review).some(unresolved)
      )
        throw new InvalidScoutReview(
          "The proposal review does not support acceptance",
        );
      if (
        (action.type === "COUNTER" || action.type === "REJECT") &&
        review &&
        !Object.values(review).includes("BLOCKED")
      )
        throw new InvalidScoutReview(
          "This action needs a blocker in the proposal review",
        );
      let plan: Plan | null | undefined = null;
      if (proposesPlan) {
        const command = action.plan;
        const commands =
          Number(Boolean(command?.optionId ?? command?.activityId)) +
          Number(Boolean(command?.moveTo)) +
          Number(Boolean(command?.create)) +
          Number(Boolean(command?.listingIndex));
        if (commands !== 1)
          throw new InvalidScoutOption("Choose one proposal command");
        const previous = current?.plan ?? planning?.previous;
        const events = new EventAgent(db, model);
        try {
          if (command?.listingIndex && planning && !planning.direction) {
            const advice = z
              .object({ result: z.object({ nearby: nearbyResultsSchema }) })
              .safeParse(s.input.eventAdvice);
            const lead = advice.success
              ? advice.data.result.nearby.leads[command.listingIndex - 1]
              : undefined;
            if (!lead)
              throw new InvalidScoutOption(
                "Choose a returned listing for the meetup",
              );
            plan = events.createListingMeetup(
              s.input.conversationId,
              lead,
              planning.members,
              planning.constraints,
            );
          } else if (
            command?.create &&
            command.start &&
            planning &&
            !planning.direction
          ) {
            plan = events.createOuting(
              s.input.conversationId,
              command.create,
              command.start,
              planning.members,
              planning.constraints,
            );
          } else if (command?.moveTo && planning && previous)
            plan = await events.moveOuting(
              s.input.conversationId,
              previous,
              command.moveTo,
              planning.members,
              planning.constraints,
            );
          else
            plan = (
              slots.find(
                (option) => option.optionId === action.plan?.optionId,
              ) ??
              slots.find(
                (option) => option.plan.activityId === action.plan?.activityId,
              )
            )?.plan;
        } catch (error) {
          if (!(error instanceof DomainError)) throw error;
          throw new InvalidScoutOption(error.message);
        }
        if (
          !plan ||
          (planning?.direction &&
            previous &&
            (planning.direction === "later"
              ? plan.start <= previous.start
              : plan.start >= previous.start))
        )
          throw new InvalidScoutOption(
            "Scout must select a feasible activity at the requested time",
          );
        if (
          current &&
          review &&
          unresolved(review.time) &&
          ![review.activity, review.location, review.cost].some(unresolved) &&
          !command?.moveTo &&
          plan.activityId !== current.plan.activityId
        )
          throw new InvalidScoutReview(
            "A time-only counter must preserve the activity",
          );
      }
      return {
        action: {
          ...result,
          plan: plan ?? null,
          proposalHash: votes
            ? (s.input.proposal?.hash ?? null)
            : (action.proposalHash ?? null),
          recipientId: internal
            ? null
            : (recipient ?? replyTo ?? onlyRecipient),
        },
      };
    })
    .addNode("persist_state", (s) => ({ action: actionSchema.parse(s.action) }))
    .addEdge(START, "receive_message")
    .addEdge("receive_message", "retrieve_memory")
    .addEdge("retrieve_memory", "reason_and_choose_action")
    .addEdge("reason_and_choose_action", "persist_state")
    .addEdge("persist_state", END)
    .compile();
}
