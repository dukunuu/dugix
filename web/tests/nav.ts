import type { Page } from "@playwright/test";

/** Where each screen lives: Library and Research in the sidebar, the rest in the account menu. */
const sidebar = new Set(["Library", "Research"]);

/** Open a screen the way a person would. On phones the sidebar is a drawer, so open it first. */
export async function openScreen(page: Page, name: string, isMobile = false) {
  if (isMobile) await page.getByRole("button", { name: "Open sidebar" }).click();
  if (name === "Chat") { await page.getByRole("button", { name: "Dugix home" }).click(); return; }
  if (sidebar.has(name)) { await page.getByRole("navigation", { name: "Workspace", exact: true }).getByRole("button", { name, exact: true }).click(); return; }
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}
