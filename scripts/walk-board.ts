// Replay the library on a second device with real stores, real transferred bytes and a loopback viewer.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBrowser } from "@hraness/ra";
import { boardSync } from "../apps/sponge/src/board-sync.ts";
import { asFile } from "../apps/sponge/src/posts.ts";
import { serveLinks } from "../apps/sponge/src/server.ts";
import { LinksStore } from "../apps/sponge/src/store.ts";
import { OWNER } from "../apps/sponge/test/fixture.ts";

const output = process.env.RA_WALK_DIR || ".ra/walks/read-a-paired-board";
mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(join(tmpdir(), "board-walk-"));
function device(name: string) {
  const path = join(scratch, name, "store.sqlite");
  const initial = new LinksStore(path, OWNER);
  initial.db.query("UPDATE device SET name=?").run(name);
  initial.close();
  return new LinksStore(path, OWNER);
}
const studio = device("Studio"), laptop = device("Laptop");
const agent = { kind: "agent", provider: "openai", app: "codex" } as const;
const at = new Date().toISOString();
const earlier = (minutes: number) => new Date(Date.parse(at) - minutes * 60_000).toISOString();
const scope = "github.com/example/daybook";
const titles = ["Release checklist", "Keyboard shortcuts", "Reading queue", "Usage by project", "Build guide"];
for (const [i, title] of titles.entries()) {
  studio.posts.add({ id: (i + 1).toString(16).padStart(16, "0"), kind: "link", at: earlier(i + 2), scope, by: agent,
    title, url: "https://example.org/review/" + i }, "cli");
}
studio.posts.add({ id: "0000000000000008", kind: "link", at: earlier(1.5), scope, by: agent,
  title: titles[0]!, why: "Use the **current checklist** for review.", url: "https://example.org/review/0?utm_source=follow-up#checks" }, "cli");
const report = "Release review";
const html = "<!doctype html><html><title>Release review</title><h1>Signed release review</h1><p>Build ready for distribution.</p>" + "<!-- layout fixture -->".repeat(5100) + "</html>";
const file = asFile("index.html", new TextEncoder().encode(html));
studio.posts.add({ id: "0000000000000006", kind: "page", at: earlier(1), scope, by: agent,
  title: "Live build preview", url: "http://127.0.0.1:4173/" }, "cli");
studio.posts.add({ id: "0000000000000007", at, by: agent, scope, kind: "file", title: report,
  why: "Signing and download checks for the next build.", files: [{ path: file.path, bytes: file.bytes, sha256: file.sha256 }] }, "cli", () => file.data);
const peer = "studio-peer";
const cursor = boardSync(laptop, "cursor", { peer });
boardSync(laptop, "apply", { peer, batch: boardSync(studio, "pull", cursor) });
function transferOneChunk() {
  const next = boardSync(laptop, "want", { peer }) as { want: unknown[] };
  if (!next.want.length) return false;
  const chunk = boardSync(studio, "read", next.want[0]);
  boardSync(laptop, "put", { peer, chunk });
  return true;
}
assert(transferOneChunk(), "the first chunk arrives before the origin disconnects");
const library = await serveLinks(laptop, { live: false, port: 0, filesPort: 0 });
let owned: Awaited<ReturnType<typeof openBrowser>> | undefined;
let sourceOpen = true;
try {
  owned = await openBrowser();
  console.log(owned.receipt.version, owned.receipt.executable);
  const page = await owned.browser.newPage({ viewport: { width: 344, height: 560 }, colorScheme: "dark" });
  page.setDefaultTimeout(60_000);
  await page.goto(library.url + "?tab=posts");
  const row = page.locator(".row").filter({ hasText: report });
  await row.getByText(/Syncing/).waitFor();
  await row.scrollIntoViewIfNeeded();
  assert.match(await row.innerText(), /Studio/);
  assert.equal(await page.locator(".brand, .c-avatar").count(), 0);
  assert.equal(await page.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor), "rgb(18, 18, 18)");
  assert.equal(await row.locator(".c-project").innerText(), "daybook");
  const preview = page.locator(".row").filter({ hasText: "Live build preview" });
  await preview.getByText("Live on Studio").waitFor();
  assert.equal(await preview.locator(".row-title :is(button,a)").count(), 0);
  const columns = () => page.locator(".rows").first().evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length);
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  async function capture(name: string) {
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal(await page.getByRole("banner").count(), 1);
    const atBottom = await page.locator(".bottom").evaluate(el => Math.abs(el.getBoundingClientRect().bottom - innerHeight) <= 1);
    assert(atBottom, "the library footer stays against the bottom of the drawer");
    await page.screenshot({ path: join(output, name) });
  }
  assert.equal(await columns(), 1);
  assert(await fits());
  await capture("01-narrow.png");
  await page.setViewportSize({ width: 760, height: 380 });
  await page.emulateMedia({ colorScheme: "light" });
  assert.equal(await page.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor), "rgb(255, 255, 255)");
  assert.equal(await columns(), 2);
  await row.getByLabel("Actions for " + report).focus();
  await page.keyboard.press("Enter");
  await row.getByRole("button", { name: "Files" }).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await row.locator("details").getAttribute("open"), null);
  await capture("02-resume.png");
  for (let n = 0; n < 16 && transferOneChunk(); n++) {}
  studio.close();
  sourceOpen = false;
  await page.reload();
  const link = row.getByRole("link", { name: report });
  await link.waitFor();
  await page.setViewportSize({ width: 1160, height: 500 });
  assert.equal(await columns(), 3);
  assert(await fits());
  await capture("03-wide.png");
  const [viewer] = await Promise.all([page.waitForEvent("popup"), link.click()]);
  await viewer.getByRole("heading", { name: "Signed release review" }).waitFor();
  await viewer.close();
  await page.reload();
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  await page.setViewportSize({ width: 344, height: 490 });
  await page.getByRole("button", { name: "New note" }).click();
  await page.getByRole("textbox", { name: "New note" }).fill("Use the **signed download** in the release checklist.");
  const [savedNote] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/api/notes") && response.request().method() === "POST"),
    page.getByRole("button", { name: "Add note", exact: true }).click(),
  ]);
  assert(savedNote.ok(), `The synthetic note could not be saved (${savedNote.status()}).`);
  await page.getByRole("textbox", { name: "New note" }).waitFor({ state: "hidden" });
  await page.locator(".note-body").filter({ hasText: "signed download" }).waitFor();
  await page.locator(".note-body strong").getByText("signed download").waitFor();
  assert(await fits());
  await capture("04-note.png");
  await page.getByRole("button", { name: "Posts", exact: true }).click();
  const repeated = page.locator(".row").filter({ hasText: titles[0]! });
  await repeated.getByText("2 shares", { exact: true }).waitFor();
  assert.equal(await repeated.count(), 1);
  await repeated.getByLabel("Actions for " + titles[0]).click();
  await repeated.getByRole("button", { name: "Share history" }).click();
  await repeated.locator(".sightings li").first().waitFor();
  assert.equal(await repeated.locator(".sightings li").count(), 2);
  await repeated.locator(".why strong").getByText("current checklist").waitFor();
  await repeated.scrollIntoViewIfNeeded();
  await page.locator(".toast").waitFor({ state: "hidden" });
  await capture("05-shares.png");
} finally {
  await owned?.close();
  await library.close();
  if (sourceOpen) studio.close();
  laptop.close();
  rmSync(scratch, { recursive: true, force: true });
}
