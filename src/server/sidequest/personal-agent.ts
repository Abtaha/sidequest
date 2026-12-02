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

const koreaClock = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Seoul",
});

export class InvalidScoutOption extends Error {}
export class InvalidScoutRecipient extends Error {}
export class InvalidScoutReview extends Error {
  constructor(
    message: string,
    readonly blocker?: Turn["counterReview"],
  ) {
    super(message);
  }
}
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
  counterReview?: {
    dimensions: z.infer<typeof proposalReviewSchema>;
    reason: string;
  };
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
            .filter(
              (message) =>
                !s.input.proposal ||
                !model.structuredReviews ||
                message.type === "INFORM" ||
                message.type === "REQUEST_INFO" ||
                message.type === "INQUIRY",
            )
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
            koreaTime: {
              start: koreaClock.format(new Date(current.plan.start)),
              end: koreaClock.format(new Date(current.plan.end)),
            },
            activitySnapshot: {
              ...activityLabels(current.activitySnapshot),
              cost: current.activitySnapshot.cost,
              capacity: current.activitySnapshot.capacity,
              tags: current.activitySnapshot.tags,
            },
          }
        : null;
      const { planning, ...publicInput } = s.input;
      const structuredReview = Boolean(model.structuredReviews && current);
      const selectingCounter =
        structuredReview &&
        (s.input.retryReview === true || s.input.retryOptionSelection === true);
      const action = await model.generate(
        `You are the independent Scout of user ${s.input.userId}. Represent only this user using their private context. Use the latest explicit preferences and corrections. Check commitments when choosing or voting on a slot. For an overlap with a confirmed plan, prefer a different time or ask your human if a conflict must be resolved. A tentative proposal may change. Share only availability or the need for a different time with other Scouts. Share only necessary planning details.

${selectingCounter ? "Resolve the recorded blocker. Scan the available options before deciding. These are usable by the group. If an option matches your user's stated alternative, select it by optionId and say what changed. For example, if your user declines a walk but would join indoor board games, select the indoor board-game option and state that you are proposing it instead. Give one plan command. If only the time is blocked, preserve the activity and choose a different slot. Return plan: null only if none of the available options or group-organized alternatives solves the blocker. In that case name the blocker and what additional choice would help. Copy counterReview.dimensions into review if supplied." : current ? "Review only the top-level proposal, including one you proposed yourself. Return a review of its activity, time, location, and cost. For each use FITS, TRADEOFF (a compromise your user would accept), BLOCKED (your user would not agree), or UNKNOWN (a specific missing fact would change the decision). Return plan: null. Explain the most important objection or ask one specific question if something is UNKNOWN. Use only your user's own context for objections. Earlier activities and times are historical. The server has already checked recorded availability." : "Help the group find a new plan. Return review: null and choose a focus for the decision."}

A revision keeps the same participants. If revisionInstruction is supplied, it is your user's latest change. Follow it ahead of older requests when proposing. In review, evaluate the new proposal first. If it already makes the requested change and fits your user, mark it compatible. Use proposal.koreaTime when evaluating a local-time preference. The same time in plan.start and plan.end is UTC; use UTC for plan commands. Mark time blocked only for a real conflict. Preserve the activity for a scheduling-only change. When proposing and no feasible option makes the requested change, ask your human what can change. Catalog cinema options reserve time for a movie outing; the film and public screening are selected separately.

${structuredReview ? "If choosing a counteroffer," : "Use PROPOSE without an active proposal and COUNTER with one. When offering a plan,"} give the Event Agent exactly one plan command:
- Select a catalog or already prepared slot with {"optionId":"1"} using the listed option ID.
- Move the same activity with {"moveTo":"<UTC start>"}. Use an exact ISO 8601 UTC start from the current request and sharedTimes. The whole duration must fit. Preserve the title, meeting place and duration. Organizer schedules are fixed. A casual park walk or group-organized outing can move.
- Create a group-organized activity with {"create":{"title":"Riverside walk","location":"Public riverside entrance, Daejeon","kind":"WALK","durationMinutes":60},"start":"<UTC start>"}. Use a plausible public meeting point grounded in the request or known options. Choose WALK, PICNIC, CASUAL_GAMES, STUDY, or MEETUP. Propose free activities people can organize themselves. Do not create an external performance, room booking or ticketed event.
- When the group meets near a sourced event, the only command is {"listingIndex":1}, using the listingIndex from eventAdvice.result.meetupOptions that matches the chosen event. This keeps the source attached and lets the Event Agent choose a shared time at the venue entrance. Never use create or copy the listing title into a draft for a sourced meetup. The event organizer controls the actual start time and admission.
${structuredReview ? "Omit type for this decision. The server records the review and turns a valid plan command into a counteroffer." : "Use CONSULT_EVENTS to ask the Event Agent to find nearby organizer listings or catalog options that fit shared interests. If eventAdvice is already present, use a fitting result, propose a group-organized activity, or ask the human one specific question. Never consult again in the same planning round. For non-proposal actions return plan: null."} State your user's position as “my user” and share only the planning trade-off. Exact times and activity details are supplied separately by the app.

${s.input.retryOptionSelection ? "Your previous proposal command was invalid, infeasible, or repeated a proposal. Use one valid command with a feasible time and different terms. If none fits, use REQUEST_HUMAN and ask a short question." : ""}

${s.input.retryRepeatedMessage ? "Your last action repeated a message. Take a different action that advances the plan, such as suggesting a different feasible option or asking your human which constraint to relax. Do not rephrase the same message." : ""}

${s.input.retryRecipientSelection ? "Your last recipient was not an eligible Scout. Copy an ID exactly from allowedRecipientIds, or use REQUEST_HUMAN if you cannot address the message." : ""}

${structuredReview ? "For this review, you can omit type because the server derives your vote from review and plan. Set type to WITHDRAW only if your user wants to leave the group entirely. Explain the reason or ask a concrete question using only details necessary for planning. Do not restate times, dates, prices, or anyone’s private notes. The app renders the exact proposal details and only humans can confirm a plan." : "Use ACCEPT when the top-level proposal fits your user. The server records votes against the version shown to you. Agent acceptance never approves for a human. Ask other Scouts about their own users if you need missing information. If incomingMessageId is supplied, respond to that message. Do not repeat a question already answered. Use REQUEST_HUMAN for a decision only your own human can make. Use WITHDRAW if your user would pass on the outing after considering the options. Give a short response without revealing private reasons. An automatically assembled group may continue without your user. For directed messages, use an exact allowedRecipientIds entry. For votes, proposals, and internal actions, use null for recipientId and let the server handle routing. One-to-one routing is automatic."}`,
        actionSchema.extend({
          type: structuredReview
            ? actionSchema.shape.type.optional()
            : z.enum([firstType!, ...otherTypes]),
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
        structuredReview
          ? {
              reviewStage: selectingCounter
                ? "select_counter"
                : "review_current_proposal",
              proposal,
              revisionInstruction: s.input.revisionInstruction,
              privateContext: s.context,
              ...(selectingCounter
                ? {
                    counterReview: s.input.counterReview,
                    options: slots.map(({ optionId, activity, plan }) => ({
                      optionId,
                      title: activity.title,
                      location: activity.location,
                      tags: activity.tags,
                      cost: activity.cost,
                      start: plan.start,
                      end: plan.end,
                    })),
                    sharedTimes: s.input.sharedTimes,
                    eventAdvice: s.input.eventAdvice,
                  }
                : {}),
              timeZone: "Asia/Seoul",
            }
          : {
              ...publicInput,
              direction: planning?.direction,
              timeZone: "Asia/Seoul",
              proposal,
              allowedRecipientIds: recipients,
              options: slots,
              privateContext: s.context,
            },
      );
      const { review: returnedReview, ...result } = action;
      const review = s.input.counterReview?.dimensions ?? returnedReview;
      const command = action.plan;
      const commands =
        Number(Boolean(command?.optionId ?? command?.activityId)) +
        Number(Boolean(command?.moveTo)) +
        Number(Boolean(command?.create)) +
        Number(Boolean(command?.listingIndex));
      let type = action.type;
      if (structuredReview) {
        if (!review)
          throw new InvalidScoutReview("This turn needs a proposal review");
        const fit = Object.values(review);
        if (fit.includes("BLOCKED")) {
          if (action.type === "WITHDRAW") type = "WITHDRAW";
          else if (selectingCounter && commands) type = "COUNTER";
          else if (
            !selectingCounter &&
            (slots.length || s.input.sharedTimes?.length)
          )
            throw new InvalidScoutReview(
              "Compare feasible alternatives for the blocker",
              { dimensions: review, reason: action.content },
            );
          else type = "REJECT";
        } else if (fit.includes("UNKNOWN")) type = "REQUEST_HUMAN";
        else type = "ACCEPT";
      }
      if (!type) throw new InvalidScoutReview("Choose an action");
      const internal =
        type === "CONSULT_EVENTS" ||
        type === "REQUEST_HUMAN" ||
        type === "END" ||
        type === "WITHDRAW";
      const proposesPlan = type === "PROPOSE" || type === "COUNTER";
      const votes = type === "ACCEPT" || type === "REJECT";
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
      const unresolved = (value: string) =>
        value === "BLOCKED" || value === "UNKNOWN";
      if (
        (type === "ACCEPT" || type === "COUNTER" || type === "REJECT") &&
        model.structuredReviews &&
        !review
      )
        throw new InvalidScoutReview("This action needs a proposal review");
      if (type === "ACCEPT" && review && Object.values(review).some(unresolved))
        throw new InvalidScoutReview(
          "The proposal review does not support acceptance",
        );
      if (
        (type === "COUNTER" || type === "REJECT") &&
        review &&
        !Object.values(review).includes("BLOCKED")
      )
        throw new InvalidScoutReview(
          "This action needs a blocker in the proposal review",
        );
      let plan: Plan | null | undefined = null;
      if (proposesPlan) {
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
          type,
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
