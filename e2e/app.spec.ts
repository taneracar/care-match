import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

async function signIn(page: Page, userId: string) {
  await page.goto("/");
  await page.getByLabel("Demo sign-in (no real auth)").selectOption(userId);
}

async function noHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test("a patient books a visit, sees it listed, and can cancel it", async ({ page }, info) => {
  // Each project gets its own patient so the two runs never fight over a slot.
  const user = info.project.name === "phone" ? "u-sam" : "u-maya";
  await signIn(page, user);
  await expect(page.getByRole("heading", { name: /^Providers for/ })).toBeVisible();
  await expect(page.getByText("Nothing booked yet.")).toBeVisible();

  const card = page.locator(".card").first();
  const provider = (await card.locator("h3").innerText()).split(",")[0];
  const time = card.locator(".times button").first();
  const label = await time.innerText();
  await time.click();
  await expect(time).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Book visit" }).click();

  await expect(page.getByText(new RegExp(`Booked with ${provider}`))).toBeVisible();
  const visit = page.locator(".visits li").first();
  await expect(visit).toContainText(label);
  await expect(visit).toContainText(provider);
  await noHorizontalScroll(page);

  await visit.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Visit cancelled.")).toBeVisible();
  await expect(page.getByText("Nothing booked yet.")).toBeVisible();
});

test("an adult-only provider opens up on the patient's 18th birthday", async ({ page }) => {
  // Riley (CA) turns 18 on Sun 20 Dec 2026. Okafor sees adults only (and works Saturdays),
  // so her first day for Riley is Mon 21 Dec; Lindqvist treats minors and is open this week.
  await signIn(page, "u-riley");
  const okafor = page.locator(".card", { hasText: "Ada Okafor" });
  const lindqvist = page.locator(".card", { hasText: "Erik Lindqvist" });
  await expect(okafor.locator(".days button").first()).toHaveText("Mon, Dec 21");
  await expect(lindqvist.locator(".days button").first()).toHaveText("Tue, Dec 8");
});

test("an uninsured patient cannot pick insurance", async ({ page }) => {
  await signIn(page, "u-sam");
  await expect(page.getByRole("radio", { name: /^Insurance/ })).toBeDisabled();
  await expect(page.getByRole("radio", { name: "Self-pay" })).toBeChecked();
});

test("the coordinator sees why providers were excluded and the PHI access log", async ({ page }) => {
  await signIn(page, "u-casey");
  await page.getByLabel("Booking for").selectOption({ label: "Maya Torres · CA · Harbor Health Plan" });
  await page.getByText(/^Not a match/).click();
  await expect(page.locator(".excluded")).toContainText("Dr. Tomas Novak");
  await expect(page.locator(".excluded")).toContainText("Not taking patients");
  await expect(page.locator(".excluded")).toContainText("Out of network for the patient's plan");
  await expect(page.getByRole("heading", { name: "PHI access log" })).toBeVisible();
  await noHorizontalScroll(page);
});

test("a provider sees the date of birth of a patient they treat, and the read is logged", async ({ page }) => {
  // Book as the coordinator so this spec does not depend on the patient spec.
  await signIn(page, "u-casey");
  await page.getByLabel("Booking for").selectOption({ label: "Riley Park · CA · Harbor Health Plan" });
  const reyes = page.locator(".card", { hasText: "Marisol Reyes" });
  await reyes.locator(".times button").first().click();
  await page.getByRole("button", { name: "Book visit" }).click();
  await expect(page.getByText(/Booked with Dr. Marisol Reyes/)).toBeVisible();

  await page.getByLabel("Demo sign-in (no real auth)").selectOption("u-reyes");
  await expect(page.locator(".visits")).toContainText("Riley Park (DOB 2008-12-20)");

  await page.getByLabel("Demo sign-in (no real auth)").selectOption("u-casey");
  await expect(page.locator("table")).toContainText("u-reyes");
  await expect(page.locator("table")).toContainText("dateOfBirth");

  // Leave no booking behind for the next project's run.
  await page.locator(".visits li", { hasText: "Riley Park" }).first().getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Visit cancelled.")).toBeVisible();
});

for (const scheme of ["light", "dark"] as const) {
  test(`no axe WCAG A/AA violations (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, "u-casey");
    await expect(page.locator(".card").first()).toBeVisible();
    await page.getByText(/^Not a match/).click();
    await page.locator(".card .times button").first().click();
    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
  });
}
