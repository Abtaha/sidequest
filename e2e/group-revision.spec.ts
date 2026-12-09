import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import SuperJSON from "superjson";
import * as s from "../src/server/db/schema";
import { MemoryService } from "../src/server/sidequest/memory";
import { NegotiationService } from "../src/server/sidequest/negotiation";
import { EventAgent } from "../src/server/sidequest/events";
import { proposalHash } from "../src/server/sidequest/constraints";
import { activityLabels } from "../src/server/sidequest/activity-labels";
import { QueueModel } from "../tests/scripted-model";
import type { AgentAction, Plan } from "../src/server/sidequest/types";

for (const size of [4, 5]) {
  test(`${size} independent browser sessions retain revisions and require every fresh approval`, async ({
    browser,
    baseURL,
  }) => {
    test.skip(
      !process.env.PLAYWRIGHT_DATABASE_URL,
      "Requires the isolated database matching the app",
    );
    const sql = postgres(process.env.PLAYWRIGHT_DATABASE_URL!);
    const db = drizzle(sql, { schema: s });
    const contexts = await Promise.all(
      Array.from({ length: size }, () => browser.newContext({ baseURL })),
    );
    const [host, reviser] = contexts;
    const call = (context: BrowserContext, procedure: string, input: unknown) =>
      context.request.post(`/api/trpc/${procedure}`, {
        headers: { origin: baseURL! },
        data: SuperJSON.serialize(input),
      });
    const result = <T>(body: unknown) =>
      SuperJSON.deserialize<T>(
        z
          .object({
            result: z.object({
              data: z.custom<Parameters<typeof SuperJSON.deserialize>[0]>(),
            }),
          })
          .parse(body).result.data,
      );
    try {
      const ids: string[] = [];
      for (const [index, context] of contexts.entries()) {
        const signup = await context.request.post("/api/auth/sign-up/email", {
          headers: { origin: baseURL! },
          data: {
            name: `Synthetic group ${size} member ${index + 1}`,
            email: randomUUID() + "@example.invalid",
            password: "Synthetic-Group-State-Test!",
          },
        });
        expect(signup.status()).toBe(200);
        ids.push(
          z
            .object({ user: z.object({ id: z.string() }) })
            .parse(await signup.json()).user.id,
        );
      }
      const catalog = await db.select().from(s.activities);
      const start = new Date(
        Math.min(...catalog.map((activity) => +activity.start)),
      );
      const end = new Date(
        Math.max(...catalog.map((activity) => +activity.end)),
      );
      const circle = randomUUID();
      await db.insert(s.profiles).values(
        ids.map((userId) => ({
          userId,
          circle,
          sharing: true,
          discoverable: true,
        })),
      );
      await db
        .insert(s.availability)
        .values(ids.map((userId) => ({ userId, start, end })));
      const created = await call(host!, "sidequest.create", {
        intent: "Find a group board game outing",
        requestId: randomUUID(),
        constraints: { minGroup: size, maxGroup: size },
      });
      expect(created.status()).toBe(200);
      const { id: sidequestId } = result<{ id: string }>(await created.json());
      const started = await call(host!, "sidequest.startNegotiation", {
        sidequestId,
        candidateIds: ids.slice(1),
      });
      expect(started.status()).toBe(200);
      const { id } = result<{ id: string }>(await started.json());
      const model = new QueueModel([]);
      const service = new NegotiationService(
        db,
        model,
        new MemoryService(db, model),
      );
      const options = await new EventAgent(db, model).options(
        await service.participants(ids, {}),
      );
      const option = options.find(
        (item) => +item.activity.end >= Date.parse(item.plan.end) + 3600_000,
      );
      expect(option).toBeDefined();
      const title = activityLabels(option!.activity).title;
      const first = option!.plan;
      const second = {
        ...first,
        start: new Date(Date.parse(first.start) + 3600_000).toISOString(),
        end: new Date(Date.parse(first.end) + 3600_000).toISOString(),
      };
      const execute = async (actor: string, action: AgentAction) => {
        const { n } = await service.load(id);
        await service.execute(id, { actor, turn: n.turn, action });
      };
      const agree = async (plan: Plan) => {
        await execute(ids[0]!, {
          type: "PROPOSE",
          recipientId: ids[1]!,
          content: "Try this slot",
          plan,
          proposalHash: null,
        });
        for (const [index, actor] of ids.entries()) {
          await execute(actor, {
            type: "ACCEPT",
            recipientId: ids[index === 0 ? 1 : 0]!,
            content: "This slot fits",
            plan: null,
            proposalHash: proposalHash(plan),
          });
        }
        return (await service.load(id)).n.activeProposalId!;
      };
      const priorId = await agree(first);
      const pages = await Promise.all(
        contexts.map((context) => context.newPage()),
      );
      const open = async (page: Page, region: string) => {
        await page.goto("/app");
        await page
          .getByRole("button", { name: "Plans", exact: true })
          .first()
          .click();
        await page
          .getByRole("region", { name: region, exact: true })
          .getByRole("button")
          .filter({ hasText: title })
          .click();
        return page.getByRole("dialog");
      };
      const approve = (page: Page, version: number) =>
        page.getByRole("button", {
          name: `Approve proposal v${version}`,
          exact: true,
        });
      for (const page of pages) await open(page, "Awaiting Approval");
      for (const page of pages.slice(0, -1)) await approve(page, 1).click();
      await expect(
        pages[0]!.getByText(
          `${size - 1} of ${size} humans have approved this version.`,
          { exact: false },
        ),
      ).toBeVisible();
      await expect(
        pages[0]!.getByText("Confirmed by every participant."),
      ).toHaveCount(0);
      await approve(pages.at(-1)!, 1).click();
      for (const page of pages)
        await expect(
          page.getByText("Confirmed by every participant."),
        ).toBeVisible();
      await pages[1]!.route(
        "**/api/trpc/sidequest.resumeNegotiation**",
        (route) => route.abort(),
      );
      await pages[0]!
        .getByLabel("Your instruction")
        .fill("Change it to a film.");
      await pages[1]!
        .getByLabel("Your instruction")
        .fill("Please move one hour later. 같은 모임 🎲");
      await pages[1]!
        .getByRole("button", { name: "Send revision to Scouts" })
        .click();
      await expect(pages[0]!.getByText("Previous proposal v1")).toBeVisible();
      await pages[0]!
        .getByRole("button", { name: "Send revision to Scouts" })
        .click();
      await expect(
        pages[0]!.getByRole("alert").filter({
          hasText:
            "The plan changed while you were editing. Review it and try again.",
        }),
      ).toBeVisible();
      for (const page of pages) {
        const panel = await open(page, "Planning In Progress");
        await expect(panel.getByText("Previous proposal v1")).toBeVisible();
        await expect(
          panel.getByRole("button", {
            name: /Approve proposal|Decline proposal/,
          }),
        ).toHaveCount(0);
      }
      const old = await call(reviser!, "sidequest.approveProposal", {
        negotiationId: id,
        proposalId: priorId,
        hash: proposalHash(first),
      });
      expect(old.status()).toBe(409);

      const nextId = await agree(second);
      for (const page of pages) {
        await expect(approve(page, 2)).toBeVisible();
        await expect(
          page.getByText(`0 of ${size} humans have approved this version.`, {
            exact: false,
          }),
        ).toBeVisible();
      }
      const holdout = contexts.at(-1)!;
      await holdout.setOffline(true);
      for (const page of [...pages.slice(0, -1)].reverse())
        await approve(page, 2).click();
      const repeated = await call(host!, "sidequest.approveProposal", {
        negotiationId: id,
        proposalId: nextId,
        hash: proposalHash(second),
      });
      expect(repeated.status()).toBe(200);
      await expect(
        pages[0]!.getByText(
          `${size - 1} of ${size} humans have approved this version.`,
          { exact: false },
        ),
      ).toBeVisible();
      expect((await service.load(id)).n.status).toBe("AWAITING_APPROVAL");
      await holdout.setOffline(false);
      const rejoined = pages.at(-1)!;
      await open(rejoined, "Awaiting Approval");
      await expect(
        rejoined.getByText(
          `${size - 1} of ${size} humans have approved this version.`,
          { exact: false },
        ),
      ).toBeVisible();
      await approve(rejoined, 2).click();
      for (const page of pages)
        await expect(
          page.getByText("Confirmed by every participant."),
        ).toBeVisible();
      expect((await service.load(id)).n.activeProposalId).toBe(nextId);
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await sql.end();
    }
  });
}
