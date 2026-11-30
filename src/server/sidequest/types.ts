import { z } from "zod";
export {
  constraintsSchema,
  type Constraints,
} from "@/lib/sidequest-constraints";
export const outingDraftSchema = z
  .object({
    title: z.string().trim().min(3).max(100),
    location: z.string().trim().min(3).max(160),
    kind: z.enum(["WALK", "PICNIC", "CASUAL_GAMES", "STUDY", "MEETUP"]),
    durationMinutes: z.number().int().min(15).max(180),
  })
  .strict();
export const outingSchema = outingDraftSchema.extend({
  reference: z
    .object({
      title: z.string().min(1).max(160),
      url: z.string().url().startsWith("https://").max(500),
      date: z.string().date(),
    })
    .strict()
    .optional(),
});
export type Outing = z.infer<typeof outingSchema>;
export const planSchema = z
  .object({
    activityId: z.string().uuid(),
    catalogHash: z.string().regex(/^[a-f0-9]{64}$/),
    start: z.string().datetime(),
    end: z.string().datetime(),
    participantIds: z.array(z.string()).min(2).max(5),
    outing: outingSchema.optional(),
  })
  .strict();
export type Plan = z.infer<typeof planSchema>;
export const candidateSchema = z
  .object({
    key: z.string().min(1).max(100),
    category: z.enum([
      "INTEREST",
      "PREFERENCE",
      "DISLIKE",
      "CONSTRAINT",
      "AVAILABILITY",
      "SOCIAL_PREFERENCE",
      "FEEDBACK",
      "EXPERIENCE",
    ]),
    content: z.string().min(1).max(500),
    value: z.record(z.unknown()).nullable(),
    scope: z.enum(["PERSISTENT", "TEMPORARY", "SESSION"]),
    confidence: z.number().int().min(0).max(100),
    explicit: z.boolean(),
    expiresAt: z.string().datetime().nullable(),
    supersedesId: z.string().uuid().nullable(),
    evidence: z.string().min(1).max(500),
  })
  .strict();
export type Candidate = z.infer<typeof candidateSchema>;
export const extractionSchema = z.object({
  memories: z.array(candidateSchema).max(12),
});
export const decisionFocus = z.enum([
  "ACTIVITY",
  "TIME",
  "LOCATION",
  "COST",
  "GROUP",
  "FIT",
  "MISSING_INFO",
]);
const fit = z.enum(["FITS", "TRADEOFF", "BLOCKED", "UNKNOWN"]);
export const proposalReviewSchema = z
  .object({
    activity: fit,
    time: fit,
    location: fit,
    cost: fit,
  })
  .strict();
export const actionSchema = z
  .object({
    type: z.enum([
      "INQUIRY",
      "INFORM",
      "PROPOSE",
      "COUNTER",
      "ACCEPT",
      "REJECT",
      "REQUEST_INFO",
      "WITHDRAW",
      "CONSULT_EVENTS",
      "REQUEST_HUMAN",
      "END",
    ]),
    recipientId: z.string().nullable(),
    content: z.string().min(1).max(1200),
    plan: planSchema.nullable(),
    proposalHash: z.string().nullable(),
    focus: decisionFocus.optional(),
  })
  .strict();
export type AgentAction = z.infer<typeof actionSchema>;
export function relativeTimeChange(instruction: string) {
  return /^\s*(?:can|could) we (?:do|go|meet|make it) (earlier|later)\s*[.!?]?\s*$/iu
    .exec(instruction)?.[1]
    ?.toLowerCase() as "earlier" | "later" | undefined;
}
export class DomainError extends Error {
  constructor(
    public code:
      | "NOT_FOUND"
      | "FORBIDDEN"
      | "CONFLICT"
      | "BAD_REQUEST"
      | "PRECONDITION_FAILED",
    message: string,
  ) {
    super(message);
  }
}
