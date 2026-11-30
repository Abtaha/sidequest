import { z } from "zod";
import { interestTerms } from "./discovery";
import { log } from "./model";

const topics = {
  "live music": ["music", "concert", "jazz", "rock", "shoegaze", "indie"],
  "arts and museums": ["art", "museum", "gallery", "photography", "exhibition"],
  cinema: ["film", "cinema", "movie", "movies"],
  "outdoor activities": [
    "walk",
    "walking",
    "outdoor",
    "nature",
    "hiking",
    "picnic",
  ],
  "games and sports": ["game", "games", "board", "sport", "sports", "climbing"],
  "food and markets": ["food", "coffee", "cafe", "market", "cooking"],
  "community festivals": ["festival", "culture", "community", "fair"],
} as const;

export function eventTopics(
  interests: Map<string, string[]>,
  publicRequest: string,
) {
  const perScout = [...interests.values()].map((values) =>
    interestTerms(values.join(" ")),
  );
  const requested = interestTerms(publicRequest);
  return Object.entries(topics)
    .map(([topic, terms]) => ({
      topic,
      matches: perScout.filter((words) => terms.some((term) => words.has(term)))
        .length,
      requested: terms.some((term) => requested.has(term)),
    }))
    .filter((entry) => entry.matches >= 2 || entry.requested)
    .sort(
      (a, b) =>
        Number(b.matches >= 2) - Number(a.matches >= 2) ||
        Number(b.requested) - Number(a.requested) ||
        b.matches - a.matches,
    )
    .slice(0, 3)
    .map(({ topic }) => topic);
}

export const eventLeadSchema = z.object({
  title: z.string().trim().min(1).max(160),
  url: z.string().url().startsWith("https://").max(500),
  date: z.string().date(),
  venue: z.string().trim().min(1).max(160),
});
export type EventLead = z.infer<typeof eventLeadSchema>;
export const nearbyResultsSchema = z.object({
  status: z.enum(["searched", "unavailable"]),
  leads: z.array(eventLeadSchema).max(4),
});
export type NearbyLookup = (
  topics: string[],
  dates: string[],
) => Promise<{
  status: "searched" | "unavailable";
  leads: EventLead[];
}>;

export const nearbyPrompt =
  "Use web search to find public, upcoming, in-person events in Daejeon, South Korea. Prefer an organizer or official venue event-detail page that explicitly lists an event date in the inclusive date range. Search for the supplied public topics, falling back to community events when no topics are supplied. Return only a JSON array of up to four objects with title, url, date (YYYY-MM-DD), and venue. Use the exact cited URLs. Omit listings without a confirmed date, recurring pages with no specific occurrence, and results outside Daejeon. Do not invent dates, venues, prices, ticket availability, or bookings. Return [] if you find no qualifying listings.";

const outputSchema = z.object({
  output: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(
          z.object({
            text: z.string().optional(),
            annotations: z
              .array(
                z.object({
                  type: z.string(),
                  url: z.string().optional(),
                }),
              )
              .optional(),
          }),
        )
        .optional(),
    }),
  ),
});

export const searchNearbyEvents: NearbyLookup = async (
  interestTopics,
  dates,
) => {
  const key = process.env.OPENROUTER_API_KEY;
  const model = process.env.OPENROUTER_MODEL;
  if (!key || !model) return { status: "unavailable", leads: [] };
  if (!dates.length) return { status: "searched", leads: [] };
  const [first, last = first] = dates;
  try {
    const response = await fetch("https://openrouter.ai/api/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({
        model,
        instructions: nearbyPrompt,
        input: JSON.stringify({
          city: "Daejeon",
          topics: interestTopics,
          first,
          last,
        }),
        tools: [
          {
            type: "openrouter:web_search",
            parameters: {
              engine: "exa",
              max_uses: 1,
              max_results: 5,
              max_total_results: 5,
            },
          },
        ],
        max_tool_calls: 1,
        max_output_tokens: 1200,
        store: false,
      }),
    });
    if (!response.ok) {
      log("nearby_event_search_unavailable", { status: response.status });
      return { status: "unavailable", leads: [] };
    }
    const result = outputSchema.parse(await response.json());
    const parts = result.output
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content ?? []);
    const cites = new Set(
      parts.flatMap((part) =>
        (part.annotations ?? [])
          .filter((annotation) => annotation.type === "url_citation")
          .map((annotation) => annotation.url),
      ),
    );
    const message = parts
      .map((part) => part.text ?? "")
      .join("")
      .trim()
      .replace(/^```(?:json)?\s*|\s*```$/giu, "");
    const candidates = z.array(z.unknown()).parse(JSON.parse(message));
    const leads = new Map<string, EventLead>();
    for (const item of candidates.slice(0, 10)) {
      const lead = eventLeadSchema.safeParse(item);
      if (!lead.success) continue;
      const { url, date } = lead.data;
      const address = new URL(url);
      if (
        address.protocol !== "https:" ||
        address.username ||
        address.password ||
        !cites.has(url) ||
        date < first! ||
        date > last!
      )
        continue;
      leads.set(url, lead.data);
    }
    return { status: "searched", leads: [...leads.values()].slice(0, 4) };
  } catch {
    log("nearby_event_search_unavailable", { reason: "transport_or_response" });
    return { status: "unavailable", leads: [] };
  }
};
