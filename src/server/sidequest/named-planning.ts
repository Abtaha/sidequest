import { checkContacts, type Participant } from "./constraints";
import { connections } from "./friends";
import type { Database } from "./storage";
import { DomainError } from "./types";

const weekdayNames = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
const datePhrase =
  /\b(?:today|tomorrow|(?:this|next) weekend|(?:on|this|next) (?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))\b/iu;

export function requestedPlanningWindows(message: string, now = new Date()) {
  const corrected = message.replace(
    /\b(?:not|rather than|instead of)\s+(?:today|tomorrow|(?:this|next) weekend)\b/giu,
    "",
  );
  const phrase = datePhrase.exec(corrected)?.[0].toLowerCase();
  if (!phrase) return undefined;
  const day = 86_400_000;
  const koreaOffset = 9 * 3_600_000;
  const localDay = Math.floor((+now + koreaOffset) / day) * day;
  const weekday = new Date(localDay).getUTCDay();
  const weekend = phrase.endsWith("weekend");
  const namedDay = weekdayNames.indexOf(phrase.split(" ").at(-1)!);
  const offset = weekend
    ? (weekday === 0 ? -1 : 6 - weekday) + (phrase.startsWith("next") ? 7 : 0)
    : namedDay >= 0
      ? (namedDay - weekday + 7) % 7 || (phrase.startsWith("next") ? 7 : 0)
      : Number(phrase === "tomorrow");
  const start = localDay - koreaOffset + offset * day;
  return [
    {
      start: new Date(start).toISOString(),
      end: new Date(start + (weekend ? 2 : 1) * day).toISOString(),
    },
  ];
}

export function isReadOnlyPlanChat(message: string) {
  const input = message.trim();
  const lookup =
    /^(?:what|which|when|who)\b.*\b(?:plans?|planned|coming up)\b|^(?:can|could|would) you\s+(?:remind|tell|show|check|list)\b.*\b(?:plans?|planned|coming up)\b/iu;
  const retelling =
    /\b(?:talked|chatted|spoke|discussed|mentioned)\s+(?:about|whether|that)\b/iu;
  const newRequest =
    /\b(?:let['’]s|(?:can|could|would) (?:you|we)|help me|i (?:want to|wanna|would like to))\s+(?:plan|find|organize|hang out|meet|book|set up|go|grab)\b/iu;
  return (
    lookup.test(input) || (retelling.test(input) && !newRequest.test(input))
  );
}

export function mightNamePeople(message: string) {
  return /\b(?:with|for)\s+[\p{Lu}][\p{L}\p{M}.'’-]+|\band\s+(?:[Ii]|me)\s+(?:can|could|would|should|together)\b/u.test(
    message,
  );
}

export function readNamedHangout(message: string) {
  const text = message.trim();
  if (isReadOnlyPlanChat(text) || /\binstead[!?.]*$/iu.test(text)) return;
  // Only extract names from requests. References in questions about existing plans and in memories are read-only.
  const planningVerb =
    /^(?:please\s+)?(?:i (?:want to|wanna|would like to)|wanna|let['’]s|(?:can|could|would) (?:you|we)|help me|plan|find|get|set up)\b/iu;
  const request = text.replace(
    /^(?:hey[,!]?\s+)?scout[,!:]?\s+|^hey[,!]?\s+/iu,
    "",
  );
  if (!planningVerb.test(request)) return;
  const trailing =
    /\s+(?:together|today|tomorrow|(?:this|next) weekend|(?:on\s+)?(?:this\s+|next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|at\s+\d[\d:. ]*(?:am|pm)?)[.!?]*$/iu;
  const intent = request
    .replace(/(\s+(?:and\s+)?me)\s+together\b/iu, "$1")
    .replace(/[!?.]+$/u, "");
  const withoutDate = intent.replace(trailing, "").replace(trailing, "");
  const afterWith = /\bwith\s+(.+)$/iu.exec(withoutDate);
  const beforeTogether = /\b(?:get|invite)\s+(.+?)\s+(?:and me|and i)\b/iu.exec(
    intent,
  );
  const name = String.raw`\p{Lu}[\p{L}\p{M}.'’-]*(?:\s+\p{Lu}[\p{L}\p{M}.'’-]*)*`;
  const subject = new RegExp(
    String.raw`(?<![\p{L}\p{M}])(${name}(?:(?:,\s*(?:and\s+)?|\s+and\s+)${name})*)(?:,\s*|\s+)and\s+(?:[Ii]|me)\s+(?:can|could|would|should|together)\b`,
    "u",
  ).exec(request);
  const span = (afterWith ?? beforeTogether ?? subject)?.[1];
  if (!span) return;
  const names = span
    .split(/\s*(?:,\s*(?:and\s+)?|\s+(?:and|&)\s+)\s*/iu)
    .map((name) => name.trim());
  if (
    names.some(
      (name) =>
        !/^[\p{L}][\p{L}\p{M}.'’ -]{0,79}$/u.test(name) ||
        /\b(?:some(?:one|body)?|any(?:one|body)?|people|friends|classmates|everyone|them|others?|my|a|the|on|after|before|at|for|live|music|food|dogs?|budget|tickets?|seats?|parking|admission|discounts?|subtitles|snacks?|options?)\b/iu.test(
          name,
        ),
    )
  )
    return;
  return { names, intent: request.replace(span, "the group") };
}

function key(name: string) {
  return name.trim().normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
}

export async function resolveNamedGroup(
  db: Database,
  ownerId: string,
  names: string[],
  loadParticipants: (ids: string[]) => Promise<Participant[]>,
): Promise<
  { clarification: string } | { selected: { id: string; name: string }[] }
> {
  const requested = [
    ...new Map(names.map((name) => [key(name), name])).values(),
  ];
  if (requested.length > 4)
    return {
      clarification:
        "I can help plan for up to five people including you. Who should I include?",
    };
  const { friends } = await connections(db, ownerId);
  const selected: { id: string; name: string }[] = [];
  for (const name of requested) {
    const term = key(name);
    const exact = friends.filter((person) => key(person.name) === term);
    const options =
      exact.length || term.includes(" ")
        ? exact
        : friends.filter((person) => key(person.name).startsWith(term + " "));
    if (options.length > 1) {
      return {
        clarification: `You have more than one friend named ${name}. Try their full name or select them from People.`,
      };
    }
    if (!options[0]) {
      return {
        clarification: `I couldn’t find ${name} in your friends list. Check the name or add them as a friend first.`,
      };
    }
    if (!selected.some((person) => person.id === options[0]!.id))
      selected.push(options[0]);
  }
  try {
    checkContacts(
      await loadParticipants([ownerId, ...selected.map((person) => person.id)]),
    );
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return {
      clarification:
        "I can’t coordinate with everyone in that group under their current planning settings. Who else would you like to plan with?",
    };
  }
  return { selected };
}
