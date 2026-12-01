import { chromium } from "playwright-core";

const localOnly = globalThis.process.argv.includes("--local-only");

const browser = await chromium.launch({
  executablePath: globalThis.process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    || (globalThis.process.platform === "win32"
      ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
      : chromium.executablePath()),
  headless: true,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
});

async function exercise(viewport, label) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const roomId = label === "desktop" ? "UiD001" : "UiM001";
  await page.goto(`http://127.0.0.1:5173/${roomId}`, { waitUntil: "domcontentloaded" });
  const onboarding = page.getByLabel("Your display name");
  await onboarding.or(page.getByLabel("Collaborative code editor")).first().waitFor({ timeout: 30_000 });
  if (await onboarding.isVisible()) {
    await page.getByRole("button", { name: "Use random" }).click();
    const randomName = await onboarding.inputValue();
    if (!/^[A-Za-z]+ \d{3}$/.test(randomName)) {
      throw new Error(`Random display name has an unexpected format: ${randomName}`);
    }
    await onboarding.fill(`Smoke ${label}`);
    await page.getByRole("button", { name: "Enter workspace" }).click();
  }
  await page.getByLabel("Collaborative code editor").waitFor();
  if (label === "desktop") {
    const app = page.locator(".app");
    if (!await app.evaluate((element) => element.classList.contains("light"))) {
      throw new Error("A first-time browser did not start in light mode.");
    }
    await page.getByLabel("Privacy settings").click();
    const settings = page.getByRole("dialog", { name: "Settings & privacy" });
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    await page.getByLabel("Privacy settings").click();
    const focusableCount = await settings.locator('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])').count();
    for (let index = 0; index < focusableCount + 1; index += 1) await page.keyboard.press("Tab");
    if (!await settings.evaluate((dialog) => dialog.contains(globalThis.document.activeElement))) {
      throw new Error("Dialog focus escaped while tabbing through settings.");
    }
    await settings.getByRole("radio", { name: "Dark" }).click();
    await settings.getByRole("radio", { name: "coral buttons" }).click();
    await settings.getByLabel("Editor theme").selectOption("forest");
    if (!await app.evaluate((element) => element.classList.contains("dark"))) {
      throw new Error("Dark workspace mode did not preview immediately.");
    }
    if (await app.getAttribute("data-accent") !== "coral") {
      throw new Error("Button colour theme did not preview immediately.");
    }
    await settings.getByRole("button", { name: "Save settings" }).click();
    if (!await page.getByLabel("Privacy settings").evaluate((button) => button === globalThis.document.activeElement)) {
      throw new Error("Dialog focus was not restored to the settings trigger.");
    }
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByLabel("Collaborative code editor").waitFor({ timeout: 30_000 });
    if (!await app.evaluate((element) => element.classList.contains("dark"))
      || await app.getAttribute("data-accent") !== "coral") {
      throw new Error("Workspace appearance did not persist after reload.");
    }
    await page.getByLabel("Privacy settings").click();
    const restoredSettings = page.getByRole("dialog", { name: "Settings & privacy" });
    if (await restoredSettings.getByLabel("Editor theme").inputValue() !== "forest") {
      throw new Error("Editor theme did not persist after reload.");
    }
    await restoredSettings.getByRole("button", { name: "Close dialog" }).click();
    await page.getByRole("button", { name: "Open audio or video call" }).click();
    const callPanel = page.getByRole("region", { name: "Peer call" });
    await callPanel.getByRole("button", { name: "Present screen" }).waitFor();
    await callPanel.getByRole("button", { name: "Audio call" }).click();
    await callPanel.getByRole("button", { name: "Share screen" }).waitFor();
    await callPanel.getByText("1", { exact: true }).waitFor();
    await callPanel.getByRole("button", { name: "Copy room link" }).waitFor();
    await callPanel.getByRole("button", { name: "Leave call" }).click();
    await callPanel.getByRole("button", { name: "Minimize call" }).click();
  }
  if (label === "desktop") await page.locator(".share-button").click();
  else await page.getByLabel("Room actions").getByRole("button", { name: "Share", exact: true }).click();
  const inviteDialog = page.getByRole("dialog", { name: "Invite people" });
  await inviteDialog.waitFor();
  if (await inviteDialog.locator("textarea").count()) {
    throw new Error("Invite dialog exposes raw connection payloads before they are requested.");
  }
  await inviteDialog.getByRole("button", { name: "Create editable invite" }).click();
  await inviteDialog.getByLabel("Room invite").waitFor({ timeout: 20_000 });
  if (await inviteDialog.locator(".signal-details textarea").count()) {
    throw new Error("Invite dialog exposes the full invite URL by default.");
  }
  await inviteDialog.getByRole("button", { name: "Show QR" }).click();
  await inviteDialog.getByRole("img", { name: "QR code for Room invite" }).waitFor();
  await page.screenshot({ path: `dist/invite-flow-${label}.png`, fullPage: true });
  await inviteDialog.getByRole("button", { name: "Close" }).click();
  if (label === "desktop") {
    await page.getByRole("button", { name: "Open group chat" }).click();
    if (await page.locator(".app").getAttribute("data-active-panel") !== "chat") {
      throw new Error("Desktop chat did not become the sole active workspace panel.");
    }
    await page.getByRole("button", { name: "Open version logs" }).click();
    if (await page.locator(".app").getAttribute("data-active-panel") !== "activity") {
      throw new Error("Desktop activity did not replace the previously open panel.");
    }
    await page.getByRole("button", { name: "Open version logs" }).click();
  } else {
    const mobileNav = page.getByLabel("Room actions");
    await mobileNav.getByRole("button", { name: "Project" }).click();
    await mobileNav.getByRole("button", { name: "Chat" }).click();
    if (await page.locator(".app").getAttribute("data-active-panel") !== "chat") {
      throw new Error("Mobile chat did not replace the project sheet.");
    }
    const chatBox = await page.getByRole("complementary", { name: "Group chat" }).boundingBox();
    if (!chatBox || chatBox.height > viewport.height * 0.72 || chatBox.y < viewport.height * 0.2) {
      throw new Error(`Mobile feature sheet covers too much editor space: ${JSON.stringify(chatBox)}`);
    }
    await mobileNav.getByRole("button", { name: "Chat" }).click();
  }
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog", { name: "Command palette" }).waitFor();
  await page.getByPlaceholder("Type a command…").fill("Analyze active");
  await page.getByRole("button", { name: /Analyze active file/ }).click();
  await page.getByRole("complementary", { name: "Developer workbench" }).waitFor();
  const workbench = page.getByRole("complementary", { name: "Developer workbench" });
  await workbench.locator(".workbench-tabs").getByRole("button", { name: "preview" }).click();
  await page.getByTitle("Sandboxed local project preview").waitFor();
  await page.frameLocator('iframe[title="Sandboxed local project preview"]').getByRole("heading", { name: "Local preview" }).waitFor();
  const previewFrame = page.getByTitle("Sandboxed local project preview");
  const sandbox = await previewFrame.getAttribute("sandbox");
  if (sandbox !== "allow-scripts") throw new Error(`${label} preview sandbox is unexpectedly permissive: ${sandbox}`);
  const previewPolicy = await page.frameLocator('iframe[title="Sandboxed local project preview"]')
    .locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
  if (!previewPolicy?.includes("connect-src 'none'") || !previewPolicy.includes("form-action 'none'")) {
    throw new Error(`${label} preview CSP is incomplete.`);
  }
  await workbench.getByRole("button", { name: "Close workbench" }).click();
  if (label === "desktop") {
    const importLineCount = Number.parseInt(globalThis.process.env.UI_SMOKE_IMPORT_LINES || "1000000", 10);
    const importFile = globalThis.Buffer.from("x\n".repeat(importLineCount));
    await page.locator('input[type="file"][hidden]').first().setInputFiles({
      name: `${importLineCount}-lines.txt`,
      mimeType: "text/plain",
      buffer: importFile,
    });
    const expectedLines = importLineCount + 1;
    const localizedLines = new Intl.NumberFormat("en-US").format(expectedLines);
    const escapedLocalized = localizedLines.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    await page.getByText(new RegExp(`^(?:${escapedLocalized}|${expectedLines}) lines$`), { exact: true }).waitFor({ timeout: 180_000 });
  }
  if (label === "desktop") await page.getByRole("button", { name: "Open direct file sharing" }).click();
  else await page.getByLabel("Room actions").getByRole("button", { name: "Files", exact: true }).click();
  const sharedFiles = page.getByRole("complementary", { name: "Shared files" });
  await sharedFiles.waitFor();
  await sharedFiles.getByText(/up to 10 GB each/).waitFor();
  await sharedFiles.locator('input[type="file"]').setInputFiles({
    name: "hello.txt",
    mimeType: "text/plain",
    buffer: globalThis.Buffer.from("Hello from p2p"),
  });
  await sharedFiles.getByText("hello.txt", { exact: true }).waitFor();
  await sharedFiles.getByRole("button", { name: "Preview hello.txt" }).click();
  await page.getByRole("dialog").getByText("Hello from p2p", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  const dimensions = await page.evaluate(() => ({
    width: globalThis.innerWidth,
    scrollWidth: globalThis.document.documentElement.scrollWidth,
  }));
  await page.screenshot({ path: `dist/ui-smoke-${label}.png`, fullPage: true });
  await context.close();
  return { label, errors, dimensions };
}

async function verifyAutomaticSignaling() {
  const room = `smoke-${Date.now()}`;
  const contexts = await Promise.all([
    browser.newContext({ viewport: { width: 900, height: 700 } }),
    browser.newContext({ viewport: { width: 900, height: 700 } }),
    browser.newContext({ viewport: { width: 900, height: 700 } }),
  ]);
  const pages = await Promise.all(contexts.map((context) => context.newPage()));
  const errors = [];
  for (const page of pages) {
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
  }
  await Promise.all(pages.map(async (page, index) => {
    await page.goto(`http://127.0.0.1:5173/${room}`, { waitUntil: "domcontentloaded" });
    const onboarding = page.getByLabel("Your display name");
    await onboarding.or(page.getByLabel("Collaborative code editor")).first().waitFor({ timeout: 30_000 });
    if (await onboarding.isVisible()) {
      await onboarding.fill(`Firebase peer ${index + 1}`);
      await page.getByRole("button", { name: "Enter workspace" }).click();
    }
    await page.getByLabel("Collaborative code editor").waitFor();
  }));
  try {
    await Promise.all(pages.map((page) =>
      page.locator('[aria-label="2 direct peer routes"]').waitFor({ state: "attached", timeout: 60_000 }),
    ));
  } catch {
    const statuses = await Promise.all(pages.map((page) =>
      page.locator(".presence-stack").getAttribute("aria-label"),
    ));
    throw new Error(`Automatic signaling did not connect. Statuses: ${JSON.stringify(statuses)}. Errors: ${errors.join(" | ")}`);
  }
  await pages[2].reload({ waitUntil: "domcontentloaded" });
  const reloadedOnboarding = pages[2].getByLabel("Your display name");
  await reloadedOnboarding.or(pages[2].getByLabel("Collaborative code editor")).first().waitFor({ timeout: 30_000 });
  if (await reloadedOnboarding.isVisible()) {
    await reloadedOnboarding.fill("Firebase peer recovered");
    await pages[2].getByRole("button", { name: "Enter workspace" }).click();
  }
  await pages[2].getByLabel("Collaborative code editor").waitFor();
  try {
    await Promise.all(pages.map((page) => page.waitForFunction(() => {
      const status = globalThis.document.querySelector(".presence-stack")?.getAttribute("aria-label") || "";
      return Number.parseInt(status, 10) >= 1;
    }, undefined, { timeout: 60_000 })));
    const recoveryName = `recovered-${Date.now()}`;
    await pages[1].getByLabel("Document name").fill(recoveryName);
    await pages[2].getByLabel("Document name").waitFor();
    await pages[2].waitForFunction(
      (expected) => (globalThis.document.querySelector('input[aria-label="Document name"]'))?.value === expected,
      recoveryName,
      { timeout: 30_000 },
    );
  } catch {
    const statuses = await Promise.all(pages.map((page) =>
      page.locator(".presence-stack").getAttribute("aria-label"),
    ));
    throw new Error(`Automatic signaling did not recover after peer reload. Statuses: ${JSON.stringify(statuses)}. Errors: ${errors.join(" | ")}`);
  }
  await Promise.all(contexts.map((context) => context.close()));
  if (errors.length) throw new Error(`automatic signaling browser errors:\n${errors.join("\n")}`);
  return { label: "firebase-signaling", peers: 3, reloadRecovered: true, errors: [] };
}

async function verifyPasswordRoom() {
  const room = `locked-${Date.now()}`;
  const errors = [];
  const hostContext = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const host = await hostContext.newPage();
  host.on("console", (message) => { if (message.type() === "error") errors.push(`host: ${message.text()}`); });
  await host.goto(`http://127.0.0.1:5173/${room}`, { waitUntil: "domcontentloaded" });
  const hostName = host.getByLabel("Your display name");
  await hostName.or(host.getByLabel("Collaborative code editor")).first().waitFor({ timeout: 30_000 });
  if (await hostName.isVisible()) {
    await hostName.fill("Room owner");
    await host.getByRole("button", { name: "Enter workspace" }).click();
  }
  await host.getByLabel("Collaborative code editor").waitFor();
  await host.waitForTimeout(1500);
  await host.getByLabel("Privacy settings").click();
  const settings = host.getByRole("dialog", { name: "Settings & privacy" });
  await settings.getByLabel("New room password").fill("correct-horse");
  await settings.getByLabel("Confirm password").fill("correct-horse");
  await settings.getByRole("button", { name: "Protect room" }).click();
  await settings.waitFor({ state: "hidden" });

  const guestContext = await browser.newContext({ viewport: { width: 900, height: 700 } });
  const guest = await guestContext.newPage();
  guest.on("console", (message) => { if (message.type() === "error") errors.push(`guest: ${message.text()}`); });
  await guest.goto(`http://127.0.0.1:5173/${room}`, { waitUntil: "domcontentloaded" });
  const unlock = guest.getByRole("dialog", { name: "Unlock private room" });
  await unlock.waitFor({ timeout: 30_000 });
  await unlock.getByLabel("Room password").fill("wrong-password");
  await unlock.getByRole("button", { name: "Unlock room" }).click();
  await unlock.getByText("Incorrect room password.", { exact: true }).waitFor();
  await unlock.getByLabel("Room password").fill("correct-horse");
  await unlock.getByRole("button", { name: "Unlock room" }).click();
  const guestName = guest.getByLabel("Your display name");
  await guestName.waitFor();
  await guestName.fill("Protected member");
  await guest.getByRole("button", { name: "Enter workspace" }).click();
  try {
    await Promise.all([
      host.locator('[aria-label="1 direct peer routes"]').waitFor({ state: "attached", timeout: 45_000 }),
      guest.locator('[aria-label="1 direct peer routes"]').waitFor({ state: "attached", timeout: 45_000 }),
    ]);
  } catch {
    throw new Error(`Password peers did not connect: ${errors.join(" | ")}`);
  }
  await Promise.all([guestContext.close(), hostContext.close()]);
  return { label: "password-room", wrongPasswordRejected: true, peers: 2, errors };
}

const results = [
  await exercise({ width: 1440, height: 900 }, "desktop"),
  await exercise({ width: 390, height: 844 }, "mobile"),
];
if (!localOnly) {
  results.push(await verifyAutomaticSignaling(), await verifyPasswordRoom());
}
await browser.close();

for (const result of results) {
  const relevantErrors = localOnly
    ? result.errors.filter((error) => !error.includes("ERR_NETWORK_ACCESS_DENIED") && !error.includes("Automatic connection is unavailable"))
    : result.errors;
  if (relevantErrors.length) throw new Error(`${result.label} browser errors:\n${relevantErrors.join("\n")}`);
  if (result.dimensions && result.dimensions.scrollWidth > result.dimensions.width) {
    throw new Error(`${result.label} has horizontal overflow: ${JSON.stringify(result.dimensions)}`);
  }
}
globalThis.console.log(JSON.stringify(results, null, 2));
