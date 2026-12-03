import { test, expect } from "@playwright/test";
test("real authentication, onboarding, saved memories, discovery and session recovery", async ({
  page,
  context,
}) => {
  const email = `synthetic-e2e-${Date.now()}@example.invalid`,
    password = "Synthetic-E2E-Password-2026!";
  await page.goto("/app");
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel("Your name").fill("Synthetic Browser Tester");
  await page.getByLabel("School email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create my Scout" }).click();
  await expect(page).toHaveURL(/\/onboarding$/);
  await page.getByText("Games", { exact: true }).click();
  await page.getByText("Music & nightlife", { exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByLabel("Ideal group size").selectOption("Small groups");
  await page.getByLabel("Personal Budget").selectOption("Under ₩10,000");
  await page.getByText("Weekends", { exact: true }).click();
  await expect(page.getByLabel(/Let Scout match me/)).toBeChecked();
  await expect(
    page.getByLabel(/Match with people across SideQuest/),
  ).toBeChecked();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page).toHaveURL(/\/onboarding\/personalize$/);
  await page.getByRole("button", { name: "Meet my Scout" }).click();
  await expect(page).toHaveURL(/\/app$/);
  const firstMessage = "I'm free Saturdays from 2 to 6 pm.";
  let releaseReply!: () => void;
  const heldReply = new Promise<void>((resolve) => {
    releaseReply = resolve;
  });
  await page.route(
    (url) => url.pathname.endsWith("/scout.sendMessage"),
    async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await heldReply;
      // The server saved the first reply, but the connection drops before the browser sees it.
      await route.abort("connectionfailed");
    },
    { times: 1 },
  );
  const homeInput = page.getByRole("textbox", { name: "Ask Scout from Home" });
  await homeInput.fill(firstMessage);
  await homeInput.press("Enter");
  const chat = page.getByRole("log", { name: "Scout conversation messages" });
  try {
    await expect(chat.getByText(firstMessage, { exact: true })).toBeVisible();
    await expect(chat.getByRole("status")).toHaveText("Scout is on it…");
    await page
      .getByRole("button", { name: "Home", exact: true })
      .first()
      .click();
    await page
      .getByRole("button", { name: "Scout", exact: true })
      .first()
      .click();
    await expect(chat.getByText(firstMessage, { exact: true })).toBeVisible();
  } finally {
    releaseReply();
  }
  await page.getByRole("button", { name: "Retry last message" }).click();
  await expect(
    chat.getByText(/Your weekly availability is now Saturday,/),
  ).toBeVisible();
  await expect(chat.getByText(firstMessage, { exact: true })).toHaveCount(1);
  const savedConversation = await page
    .getByRole("combobox", { name: "Scout conversation", exact: true })
    .inputValue();
  await page.getByRole("button", { name: "Home", exact: true }).first().click();
  await homeInput.fill("I'm free Sundays from 3 to 6 pm.");
  await page
    .getByRole("button", { name: "Send to Scout", exact: true })
    .click();
  await expect(
    chat.getByText(/Your weekly availability is now Sunday,/),
  ).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: "Scout conversation", exact: true }),
  ).toHaveValue(savedConversation);
  await expect(chat.getByText(firstMessage, { exact: true })).toHaveCount(1);
  await expect(
    page.getByText("Preferred group size: Small groups", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  // Select the particular memory by its persisted content, not a local mock ID.
  const editor = page.getByLabel("Edit SOCIAL_PREFERENCE memory");
  await editor.fill("Prefers relaxed groups with room for conversation");
  await Promise.all([
    page.waitForResponse(
      (response) => response.url().includes("memory.update") && response.ok(),
    ),
    editor
      .locator("..")
      .getByRole("button", { name: "Save memory", exact: true })
      .click(),
  ]);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(
    page.getByText("Prefers relaxed groups with room for conversation", {
      exact: true,
    }),
  ).toBeVisible();
  await page.reload();
  await page
    .getByRole("button", { name: "Scout", exact: true })
    .first()
    .click();
  await expect(
    page.getByText("Prefers relaxed groups with room for conversation", {
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("textbox", { name: "Message Scout" })
    .fill("I'm free weekdays from 2 to 6 pm.");
  await page.getByRole("button", { name: "Send message to Scout" }).click();
  await expect(
    page.getByText(
      /Your weekly availability is now Monday, Tuesday, Wednesday, Thursday, Friday/,
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const weekly = page.getByRole("group", { name: /Weekly availability/ });
  await expect(weekly.getByRole("combobox")).toHaveCount(7);
  await expect(weekly.getByLabel("Start").nth(2)).toHaveValue("14:00");
  const openDiscovery = page.getByLabel(/Match with people across SideQuest/);
  await expect(openDiscovery).toBeChecked();
  await openDiscovery.uncheck();
  await page
    .getByLabel("Planning circle", { exact: true })
    .fill("synthetic-campus");
  await page.getByRole("button", { name: "Save preferences" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page
    .getByRole("button", { name: "People", exact: true })
    .first()
    .click();
  await page
    .getByRole("searchbox", { name: "Search by name" })
    .fill("Synthetic Scout User 1");
  await expect(
    page.getByRole("article", { name: "Synthetic Scout User 1", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Discover", exact: true })
    .first()
    .click();
  await expect(
    page.getByText("Board game meetup", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Log out", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto("/app");
  await expect(page).toHaveURL(/\/login$/);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await page.getByLabel("School email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page
    .getByRole("button", { name: "Log in to SideQuest", exact: true })
    .click();
  await expect(page).toHaveURL(/\/app$/);
  await page
    .getByRole("button", { name: "Scout", exact: true })
    .first()
    .click();
  await expect(
    page.getByText("Prefers relaxed groups with room for conversation", {
      exact: true,
    }),
  ).toBeVisible();
  const anonymous = await context.browser()!.newContext();
  const anonymousPage = await anonymous.newPage();
  await anonymousPage.goto(new URL("/app", page.url()).toString());
  await expect(anonymousPage).toHaveURL(/\/login$/);
  await anonymous.close();
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("button", { name: "Open profile settings", exact: true })
    .click();
  await expect(page.getByLabel("Planning circle", { exact: true })).toHaveValue(
    "synthetic-campus",
  );
  await expect(openDiscovery).not.toBeChecked();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.keyboard.press("Escape");
});
