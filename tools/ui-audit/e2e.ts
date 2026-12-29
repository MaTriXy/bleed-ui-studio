// End-to-end functional suite:
//   - core: create / move / resize / undo / redo
//   - autolayout: Shift+A / Auto Layout toggle + child layout
//   - photo: lasso, wand, object-select, brush, adjust
//   - sync-bc: 2-tab BroadcastChannel convergence
//   - sync-e2ee: 2-context #room=&key= E2EE sync + wire opacity + wrong-key Peer C
//   - agent: short-lived session POST /agent/<sid>/rpc + /mcp + render.png + revoke (401/404/410)

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AuditBrowser, type AuditPage, MOD_META, MOD_SHIFT } from "./cdp.ts";
import { INIT_OBSERVER_SCRIPT } from "./inject.ts";
import { isPngSignature, readPngHeader } from "./png.ts";
import { callDebugHook, clickFirst, findElementCenter, waitForAppReady, waitTwoRafs } from "./states.ts";

export type E2eGroup = "core" | "autolayout" | "photo" | "sync-bc" | "sync-e2ee" | "agent";

export interface E2eCheck {
  id: string;
  group: E2eGroup;
  status: "pass" | "fail" | "skip";
  durationMs: number;
  message: string;
  detail?: Record<string, unknown>;
}

export interface E2eReport {
  schema: "bd-ui-audit-e2e/v1";
  timestamp: string;
  url: string;
  passed: boolean;
  counts: { pass: number; fail: number; skip: number; total: number };
  checks: E2eCheck[];
  durationMs: number;
}

export interface E2eOptions {
  url: string;
  outDir?: string;
  dpr?: number;
  only?: E2eGroup[];
  timeoutMs?: number;
  offline?: boolean;
}

function redactTokens(s: string): string {
  return s.replace(/bda_[A-Za-z0-9_-]{8,}/g, "bda_[REDACTED]");
}

function sha256Hex(s: string | Uint8Array): string {
  return createHash("sha256").update(s).digest("hex");
}

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

async function docState(page: AuditPage): Promise<{
  digest: string | null;
  layers: number;
  hasApp: boolean;
  text: string;
}> {
  return await page.eval(`(async () => {
    const h = window.__bdDebug || window.__BD_QA__;
    let digest = null;
    if (h && typeof h.docDigest === "function") {
      try { digest = String(await h.docDigest()); } catch {}
    }
    const layers = document.querySelectorAll('.bd-layer, [role="treeitem"]').length;
    const hasApp = Boolean(document.querySelector(".bd-app, .bd-canvas") || h);
    const tree = document.querySelector(".bd-tree, .bd-left");
    const text = tree ? (tree.textContent || "").slice(0, 4000) : "";
    return { digest, layers, hasApp, text };
  })()`);
}

async function shotHash(page: AuditPage): Promise<string> {
  return sha256Hex(await page.screenshot()).slice(0, 16);
}

async function waitFor(fn: () => Promise<boolean>, timeoutMs: number, stepMs = 100): Promise<boolean> {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    if (await fn()) return true;
    await Bun.sleep(stepMs);
  }
  return false;
}

async function openReadyPage(
  browser: AuditBrowser,
  url: string,
  opts: { dpr: number; timeoutMs: number; contextId?: string; captureWs?: boolean; offline?: boolean },
): Promise<AuditPage> {
  const page = await browser.newPage({
    contextId: opts.contextId,
    viewport: { width: 1440, height: 900 },
    dpr: opts.dpr,
    captureWs: opts.captureWs,
    captureRequestUrls: opts.captureWs,
    offline: opts.offline,
  });
  await page.addInitScript(INIT_OBSERVER_SCRIPT);
  await page.goto(url, { timeoutMs: opts.timeoutMs });
  await waitForAppReady(page, opts.timeoutMs);
  return page;
}

function withQa(rawUrl: string, params: Record<string, string> = {}, hash?: string): string {
  const u = new URL(rawUrl);
  if (!u.searchParams.has("qa")) u.searchParams.set("qa", "1");
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (hash !== undefined) u.hash = hash;
  return u.toString();
}

export async function runE2e(browser: AuditBrowser, opts: E2eOptions): Promise<E2eReport> {
  const tStart = performance.now();
  const dpr = opts.dpr ?? 2;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const groups = new Set<E2eGroup>(
    opts.only && opts.only.length > 0
      ? opts.only
      : ["core", "autolayout", "photo", "sync-bc", "sync-e2ee", "agent"],
  );
  const checks: E2eCheck[] = [];

  const runCheck = async (
    id: string,
    group: E2eGroup,
    fn: () => Promise<{ status: "pass" | "fail" | "skip"; message: string; detail?: Record<string, unknown> }>,
  ) => {
    const t0 = performance.now();
    try {
      const r = await fn();
      checks.push({
        id,
        group,
        status: r.status,
        durationMs: Math.round(performance.now() - t0),
        message: redactTokens(r.message),
        detail: r.detail,
      });
    } catch (err) {
      checks.push({
        id,
        group,
        status: "fail",
        durationMs: Math.round(performance.now() - t0),
        message: redactTokens(err instanceof Error ? err.message : String(err)),
      });
    }
  };

  // 1. Core create / move / resize / undo / redo + 2. Auto Layout
  if (groups.has("core") || groups.has("autolayout")) {
    const page = await openReadyPage(browser, withQa(opts.url, { sample: "empty" }), {
      dpr,
      timeoutMs,
      offline: opts.offline,
    });
    try {
      const init = await docState(page);
      const stage = await findElementCenter(page, [".bd-stage", ".bd-canvas"]);

      if (groups.has("core")) {
        let beforeCreateDigest = init.digest;
        let beforeCreateShot = "";
        let afterCreateDigest: string | null = null;
        let afterCreateShot = "";

        await runCheck("core.create-rect", "core", async () => {
          if (!init.hasApp || !stage) {
            return { status: "skip", message: "Editor canvas (.bd-app / .bd-canvas) not present" };
          }
          beforeCreateShot = await shotHash(page);
          const picked = await clickFirst(page, ['.bd-tool[aria-label="Rectangle"]', '[data-tool="rect"]']);
          if (!picked) await page.keyPress("r");
          await page.drag({ x: stage.x - 100, y: stage.y - 70 }, { x: stage.x + 100, y: stage.y + 70 }, 8);
          await waitTwoRafs(page);
          const after = await docState(page);
          afterCreateDigest = after.digest;
          afterCreateShot = await shotHash(page);
          const changed =
            (beforeCreateDigest && after.digest && beforeCreateDigest !== after.digest) ||
            after.layers > init.layers ||
            afterCreateShot !== beforeCreateShot;
          if (page.hygiene.wasmTraps.length > 0) {
            return { status: "fail", message: `WASM trap during create: ${page.hygiene.wasmTraps[0]}` };
          }
          return changed
            ? { status: "pass", message: `Rectangle created (layers ${init.layers} -> ${after.layers})` }
            : { status: "fail", message: "No digest, layer count, or screenshot change after drawing rectangle" };
        });

        await runCheck("core.move-node", "core", async () => {
          if (!init.hasApp || !stage) return { status: "skip", message: "Editor canvas not present" };
          const b = await docState(page);
          const bShot = await shotHash(page);
          await page.keyPress("v");
          await page.drag({ x: stage.x, y: stage.y }, { x: stage.x + 60, y: stage.y + 40 }, 6);
          await waitTwoRafs(page);
          const a = await docState(page);
          const aShot = await shotHash(page);
          const changed = (b.digest && a.digest && b.digest !== a.digest) || aShot !== bShot;
          return changed
            ? { status: "pass", message: "Node moved via pointer drag" }
            : { status: "fail", message: "Moving selected node produced no state or pixel change" };
        });

        await runCheck("core.resize-node", "core", async () => {
          if (!init.hasApp || !stage) return { status: "skip", message: "Editor canvas not present" };
          const b = await docState(page);
          const bShot = await shotHash(page);
          const wPt = await findElementCenter(page, [
            'input[aria-label="Width"]',
            'input[aria-label="W"]',
            '[data-qa-anchor="insp-input-w"] input',
            '[data-field="w"] input',
          ]);
          if (wPt) {
            await page.click(wPt.x, wPt.y);
            await page.keyPress("a", { modifiers: MOD_META });
            await page.insertText("320");
            await page.keyPress("Enter");
          } else {
            await page.drag({ x: stage.x + 160, y: stage.y + 110 }, { x: stage.x + 220, y: stage.y + 150 }, 6);
          }
          await waitTwoRafs(page);
          const a = await docState(page);
          const aShot = await shotHash(page);
          const changed = (b.digest && a.digest && b.digest !== a.digest) || aShot !== bShot;
          return changed
            ? { status: "pass", message: wPt ? "Node resized via W field" : "Node resized via handle drag" }
            : { status: "fail", message: "Resizing selected node produced no state or pixel change" };
        });

        await runCheck("core.undo-redo", "core", async () => {
          if (!init.hasApp || !stage) return { status: "skip", message: "Editor canvas not present" };
          const beforeUndo = await docState(page);
          const beforeShot = await shotHash(page);
          await page.click(stage.x + 60, stage.y + 40);
          await page.keyPress("z", { modifiers: MOD_META });
          await waitTwoRafs(page);
          const afterUndo = await docState(page);
          const undoShot = await shotHash(page);
          const undid =
            (beforeUndo.digest && afterUndo.digest && beforeUndo.digest !== afterUndo.digest) ||
            undoShot !== beforeShot ||
            (afterCreateDigest !== null && afterUndo.digest === beforeCreateDigest);
          await page.keyPress("z", { modifiers: MOD_META | MOD_SHIFT });
          await waitTwoRafs(page);
          const afterRedo = await docState(page);
          const redoShot = await shotHash(page);
          const redid =
            beforeUndo.digest && afterRedo.digest
              ? afterRedo.digest === beforeUndo.digest
              : redoShot !== undoShot;
          if (!undid) return { status: "fail", message: "Cmd+Z did not change document state" };
          if (!redid) return { status: "fail", message: "Cmd+Shift+Z did not restore pre-undo state" };
          return { status: "pass", message: "Undo and redo reverted and restored state cleanly" };
        });
      }

      if (groups.has("autolayout")) {
        await runCheck("autolayout.enable", "autolayout", async () => {
          if (!init.hasApp || !stage) return { status: "skip", message: "Editor canvas not present" };
          const b = await docState(page);
          const clicked = await clickFirst(page, [
            '[aria-label*="Auto layout" i]',
            '[aria-label*="Add auto layout" i]',
            '[data-action="auto-layout"]',
          ]);
          if (!clicked) {
            await page.keyPress("A", { modifiers: MOD_SHIFT });
          }
          await waitTwoRafs(page);
          const hasUi = await page.eval<boolean>(
            `Boolean(document.querySelector('.bd-align9, [data-layout-mode="row"], [data-layout-mode="col"], [data-layout="auto"], [aria-label*="Gap" i]'))`,
          );
          const a = await docState(page);
          if (page.hygiene.wasmTraps.length > 0) {
            return { status: "fail", message: `WASM trap in Auto Layout: ${page.hygiene.wasmTraps[0]}` };
          }
          const ok = hasUi || (b.digest !== null && a.digest !== null && b.digest !== a.digest);
          return ok
            ? { status: "pass", message: "Auto Layout enabled without errors" }
            : { status: "fail", message: "Auto Layout trigger did not update UI or docDigest" };
        });
      }
    } finally {
      await page.close();
    }
  }

  // 3. Photo mode: lasso, wand, object-select, brush, adjust
  if (groups.has("photo")) {
    const page = await openReadyPage(browser, withQa(opts.url, { sample: "photo", mode: "photo" }), {
      dpr,
      timeoutMs,
      offline: opts.offline,
    });
    try {
      const switched =
        (await clickFirst(page, ['.bd-mode[aria-label="Photo"]', '.bd-mode[data-mode="photo"]'])) ||
        (await callDebugHook(page, ["setMode"], ["photo"]));
      const stage = await findElementCenter(page, [".bd-stage", ".bd-canvas"]);

      const photoTools: Array<{ id: string; label: string; sels: string[]; action: "drag" | "click" }> = [
        { id: "photo.lasso", label: "Lasso", sels: ['[aria-label*="Lasso" i]', '[data-tool="lasso"]'], action: "drag" },
        { id: "photo.wand", label: "Magic wand", sels: ['[aria-label*="Wand" i]', '[data-tool="wand"]'], action: "click" },
        { id: "photo.object-select", label: "Object select", sels: ['[aria-label*="Object" i]', '[data-tool="object-select"]'], action: "drag" },
        { id: "photo.brush", label: "Brush", sels: ['[aria-label*="Brush" i]', '[data-tool="brush"]'], action: "drag" },
      ];

      for (const tool of photoTools) {
        await runCheck(tool.id, "photo", async () => {
          if (!switched || !stage) return { status: "skip", message: "Photo mode or canvas not available" };
          const picked =
            (await clickFirst(page, tool.sels)) ||
            (await callDebugHook(page, ["setTool"], [tool.id.replace("photo.", "")]));
          if (!picked) return { status: "skip", message: `${tool.label} tool control not found` };
          const bShot = await shotHash(page);
          const bDoc = await docState(page);
          if (tool.action === "drag") {
            await page.drag({ x: stage.x - 50, y: stage.y - 40 }, { x: stage.x + 50, y: stage.y + 40 }, 8);
          } else {
            await page.click(stage.x, stage.y);
          }
          await waitTwoRafs(page);
          if (page.hygiene.wasmTraps.length > 0) {
            return { status: "fail", message: `WASM trap in ${tool.label}: ${page.hygiene.wasmTraps[0]}` };
          }
          const aShot = await shotHash(page);
          const aDoc = await docState(page);
          const changed = aShot !== bShot || (bDoc.digest && aDoc.digest && bDoc.digest !== aDoc.digest);
          if (tool.id === "photo.brush" && !changed) {
            return { status: "fail", message: "Brush stroke produced no pixel or digest change" };
          }
          return {
            status: "pass",
            message: `${tool.label} exercised cleanly (changed=${Boolean(changed)})`,
          };
        });
      }

      await runCheck("photo.adjust", "photo", async () => {
        if (!switched || !stage) return { status: "skip", message: "Photo mode or canvas not available" };
        const opened =
          (await clickFirst(page, ['[aria-label*="Add adjustment" i]', '[data-action="add-adjustment"]', ".bd-adj-head", '[data-adj="curves"]'])) ||
          (await callDebugHook(page, ["openAdjustment", "addAdjustment"], ["exposure"]));
        if (!opened) return { status: "skip", message: "Adjustment control not found" };
        await waitTwoRafs(page);
        if (page.hygiene.wasmTraps.length > 0) {
          return { status: "fail", message: `WASM trap in adjustment: ${page.hygiene.wasmTraps[0]}` };
        }
        return { status: "pass", message: "Photo adjustment control invoked without errors" };
      });
    } finally {
      await page.close();
    }
  }

  // 4. 2-tab BroadcastChannel sync (same browser context)
  if (groups.has("sync-bc")) {
    await runCheck("sync.broadcast-channel", "sync-bc", async () => {
      const docId = `e2e-bc-${randomBytes(4).toString("hex")}`;
      const url = withQa(opts.url, { doc: docId });
      const tabA = await openReadyPage(browser, url, { dpr: 1, timeoutMs, offline: opts.offline });
      const tabB = await openReadyPage(browser, url, { dpr: 1, timeoutMs, offline: opts.offline });
      try {
        const sA0 = await docState(tabA);
        if (!sA0.hasApp) return { status: "skip", message: "Editor app not present" };
        const stage = await findElementCenter(tabA, [".bd-stage", ".bd-canvas"]);
        if (!stage) return { status: "skip", message: "Canvas stage not found" };
        await tabA.keyPress("r");
        await tabA.drag({ x: stage.x - 60, y: stage.y - 40 }, { x: stage.x + 60, y: stage.y + 40 }, 6);
        await waitTwoRafs(tabA);
        const sA1 = await docState(tabA);
        if (sA1.digest === null && sA1.layers === sA0.layers) {
          return { status: "skip", message: "No docDigest hook or layer delta to observe BroadcastChannel sync" };
        }
        const converged = await waitFor(async () => {
          const sB = await docState(tabB);
          if (sA1.digest && sB.digest) return sB.digest === sA1.digest;
          return sB.layers === sA1.layers && sA1.layers > sA0.layers;
        }, 3000);
        return converged
          ? { status: "pass", message: `2-tab BroadcastChannel converged (layers=${sA1.layers})` }
          : { status: "fail", message: "Tab B did not converge with Tab A within 3s" };
      } finally {
        await Promise.allSettled([tabA.close(), tabB.close()]);
      }
    });
  }

  // 5. 2-context E2EE #room=&key= sync + wire opacity + wrong-key Peer C
  if (groups.has("sync-e2ee")) {
    await runCheck("sync.e2ee-room", "sync-e2ee", async () => {
      const roomId = `e2e-${randomBytes(6).toString("hex")}`;
      const key = b64url(randomBytes(32));
      const badKey = b64url(randomBytes(32));
      const canary = `CANARY_E2EE_${randomBytes(4).toString("hex")}`;
      const canaryB64 = Buffer.from(canary, "utf8").toString("base64").replace(/=+$/, "");
      const roomUrl = withQa(opts.url, {}, `room=${roomId}&key=${key}`);
      const badUrl = withQa(opts.url, {}, `room=${roomId}&key=${badKey}`);

      const ctxA = await browser.newContext({ dpr: 1 });
      const ctxB = await browser.newContext({ dpr: 1 });
      const ctxC = await browser.newContext({ dpr: 1 });
      try {
        const peerA = await openReadyPage(browser, roomUrl, { dpr: 1, timeoutMs, contextId: ctxA, captureWs: true, offline: opts.offline });
        const peerB = await openReadyPage(browser, roomUrl, { dpr: 1, timeoutMs, contextId: ctxB, captureWs: true, offline: opts.offline });
        const sA0 = await docState(peerA);
        if (!sA0.hasApp) return { status: "skip", message: "Editor app not present" };

        const createdViaHook = await callDebugHook(peerA, ["createNamedNode", "createText"], [canary]);
        if (!createdViaHook) {
          const stage = await findElementCenter(peerA, [".bd-stage", ".bd-canvas"]);
          if (stage) {
            await peerA.keyPress("t");
            await peerA.click(stage.x, stage.y);
            await peerA.insertText(canary);
            await peerA.keyPress("Escape");
          }
        }
        await waitTwoRafs(peerA);
        const sA1 = await docState(peerA);

        const converged = await waitFor(async () => {
          const sB = await docState(peerB);
          if (sA1.digest && sB.digest && sA1.digest !== sA0.digest) return sB.digest === sA1.digest;
          return sB.text.includes(canary) || (sB.layers > sA0.layers && sB.layers === sA1.layers);
        }, 3500);

        // Wire opacity check: key and canary must never appear in HTTP URLs or WS frames.
        const allUrls = [...peerA.hygiene.requestUrls, ...peerB.hygiene.requestUrls];
        const allFrames = [...peerA.hygiene.wsFrames, ...peerB.hygiene.wsFrames];
        const keyLeaked =
          allUrls.some((u) => u.includes(key)) ||
          allFrames.some((f) => f.payload.includes(key));
        const canaryLeaked = allFrames.some((f) => {
          if (f.payload.includes(canary) || f.payload.includes(canaryB64)) return true;
          if (f.opcode === 2) {
            try {
              const raw = Buffer.from(f.payload, "base64").toString("utf8");
              if (raw.includes(canary)) return true;
            } catch {
              // ignore
            }
          }
          return false;
        });

        // Wrong-key Peer C must not crash or read canary.
        const peerC = await openReadyPage(browser, badUrl, { dpr: 1, timeoutMs, contextId: ctxC, offline: opts.offline });
        await Bun.sleep(600);
        const sC = await docState(peerC);
        const cSawCanary = sC.text.includes(canary);
        const cTrapped = peerC.hygiene.wasmTraps.length > 0;

        if (keyLeaked) return { status: "fail", message: "E2EE room key leaked onto HTTP URL or WebSocket frame!" };
        if (canaryLeaked) return { status: "fail", message: "E2EE canary string appeared in plaintext on WebSocket frame!" };
        if (cTrapped) return { status: "fail", message: `Wrong-key Peer C hit WASM trap: ${peerC.hygiene.wasmTraps[0]}` };
        if (cSawCanary) return { status: "fail", message: "Wrong-key Peer C was able to read E2EE canary!" };
        if (!converged) {
          return {
            status: allFrames.length === 0 ? "skip" : "fail",
            message:
              allFrames.length === 0
                ? "No WebSocket relay frames observed (room relay not active)"
                : `Peer B did not converge with Peer A (${allFrames.length} WS frames observed)`,
          };
        }
        return {
          status: "pass",
          message: `E2EE sync converged (${allFrames.length} opaque WS frames, zero key/canary leaks, wrong-key Peer C isolated)`,
        };
      } finally {
        await Promise.allSettled([
          browser.closeContext(ctxA),
          browser.closeContext(ctxB),
          browser.closeContext(ctxC),
        ]);
      }
    });
  }

  // 6. Short-lived agent session: POST /agent/<sid>/rpc + /mcp + render.png + revoke
  if (groups.has("agent")) {
    const origin = new URL(opts.url).origin;
    let healthOk = false;
    try {
      const hr = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(3000) });
      healthOk = hr.ok;
    } catch {
      healthOk = false;
    }

    await runCheck("agent.session-lifecycle", "agent", async () => {
      if (!healthOk) {
        return { status: "skip", message: `${origin}/healthz not reachable (requires apps/server)` };
      }

      const page = await openReadyPage(browser, withQa(opts.url), { dpr: 1, timeoutMs, offline: opts.offline });
      let probeWs: WebSocket | null = null;
      try {
        let sid = "";
        let token = "";
        let mode: "hook" | "ui" | "server-ws-probe" = "hook";

        const minted = await page.eval<{ sid?: string; token?: string } | null>(`(async () => {
          const h = window.__bdDebug || window.__BD_QA__;
          if (h && typeof h.createAgentSession === "function") {
            return await h.createAgentSession({ ttlMs: 60000, scope: "edit", name: "ui-audit" });
          }
          return null;
        })()`);
        if (minted?.sid && minted?.token) {
          sid = minted.sid;
          token = minted.token;
          mode = "hook";
        } else {
          // Try Agents rail UI
          await clickFirst(page, ['.bd-rail-item[aria-label="Agents"]', ".bd-rail-item"], "agents");
          await clickFirst(page, ['[data-action="new-agent-session"]', '[aria-label*="New session" i]', "button"], "connect");
          await Bun.sleep(200);
          const scraped = await page.eval<{ sid: string; token: string } | null>(`(() => {
            const txt = document.body ? document.body.innerText : "";
            const tm = txt.match(/bda_[A-Za-z0-9_-]{20,}/);
            const sm = txt.match(/\\/agent\\/([A-Za-z0-9_-]{6,})/);
            if (tm && sm) return { sid: sm[1], token: tm[0] };
            const tAttr = document.querySelector("[data-agent-token]")?.getAttribute("data-agent-token");
            const sAttr = document.querySelector("[data-agent-sid]")?.getAttribute("data-agent-sid");
            if (tAttr && sAttr) return { sid: sAttr, token: tAttr };
            return null;
          })()`);
          if (scraped) {
            sid = scraped.sid;
            token = scraped.token;
            mode = "ui";
          }
        }

        // Fallback: register directly against apps/server WS /ws/agent/<sid> per CONTRACTS.md §7.
        if (!sid || !token) {
          mode = "server-ws-probe";
          sid = `qa_${randomBytes(8).toString("hex")}`;
          token = `bda_${b64url(randomBytes(32))}`;
          const wsUrl = origin.replace(/^http/, "ws") + `/ws/agent/${sid}`;
          const tinyPngB64 =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
          probeWs = await new Promise<WebSocket>((res, rej) => {
            const ws = new WebSocket(wsUrl);
            const t = setTimeout(() => rej(new Error(`WS ${wsUrl} timed out`)), 4000);
            ws.addEventListener("open", () => {
              clearTimeout(t);
              ws.send(
                JSON.stringify({
                  type: "register",
                  token_sha256: sha256Hex(token),
                  expires_ms: Date.now() + 60000,
                  scope: "edit",
                  name: "ui-audit",
                }),
              );
              res(ws);
            }, { once: true });
            ws.addEventListener("error", () => {
              clearTimeout(t);
              rej(new Error(`WS ${wsUrl} failed to connect`));
            }, { once: true });
            ws.addEventListener("message", (ev) => {
              try {
                const msg = JSON.parse(String(ev.data)) as { id?: string | number; body?: unknown };
                if (msg.id === undefined) return;
                const body = typeof msg.body === "string" ? JSON.parse(msg.body) : (msg.body as Record<string, unknown>);
                let reply: unknown = { v: 1, ok: true, result: { probe: true } };
                if (body && body.jsonrpc === "2.0") {
                  if (body.method === "initialize") {
                    reply = { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "ui-audit-probe", version: "0.1.0" } } };
                  } else if (body.method === "tools/list") {
                    reply = { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "render_png", inputSchema: { type: "object" } }] } };
                  } else {
                    reply = { jsonrpc: "2.0", id: body.id, result: {} };
                  }
                } else if (body && body.cmd === "render.png") {
                  reply = { v: 1, ok: true, result: { width: 1, height: 1, png_base64: tinyPngB64 } };
                }
                ws.send(JSON.stringify({ id: msg.id, body: reply }));
              } catch {
                // ignore
              }
            });
          });
          await Bun.sleep(100);
        }

        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        };

        // Bad token must be rejected.
        const badRes = await fetch(`${origin}/agent/${sid}/rpc`, {
          method: "POST",
          headers: { ...headers, Authorization: "Bearer bda_invalid_token_0000000000000000000000000" },
          body: JSON.stringify({ v: 1, id: "bad-1", cmd: "doc.get", params: {} }),
          signal: AbortSignal.timeout(5000),
        });
        if (![401, 403, 404].includes(badRes.status)) {
          return { status: "fail", message: `Bad agent token returned HTTP ${badRes.status} (expected 401/403/404)` };
        }

        // 1) POST /agent/<sid>/rpc
        const rpcRes = await fetch(`${origin}/agent/${sid}/rpc`, {
          method: "POST",
          headers,
          body: JSON.stringify({ v: 1, id: "qa-1", cmd: "doc.get", params: {} }),
          signal: AbortSignal.timeout(10000),
        });
        if (rpcRes.status !== 200) {
          return { status: "fail", message: `POST /agent/<sid>/rpc returned HTTP ${rpcRes.status} (mode=${mode})` };
        }

        // 2) POST /agent/<sid>/mcp (initialize + tools/list)
        const mcpInit = await fetch(`${origin}/agent/${sid}/mcp`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ui-audit", version: "0.1.0" } },
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (mcpInit.status !== 200) {
          return { status: "fail", message: `POST /agent/<sid>/mcp initialize returned HTTP ${mcpInit.status}` };
        }
        const mcpTools = await fetch(`${origin}/agent/${sid}/mcp`, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
          signal: AbortSignal.timeout(10000),
        });
        if (mcpTools.status !== 200) {
          return { status: "fail", message: `POST /agent/<sid>/mcp tools/list returned HTTP ${mcpTools.status}` };
        }

        // 3) render.png (GET endpoint first, else RPC render.png)
        let renderDims = "";
        const pngRes = await fetch(`${origin}/agent/${sid}/render.png?scale=1`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15000),
        });
        if (pngRes.status === 200 && (pngRes.headers.get("content-type") || "").includes("image/png")) {
          const bytes = new Uint8Array(await pngRes.arrayBuffer());
          if (!isPngSignature(bytes)) {
            return { status: "fail", message: "GET /agent/<sid>/render.png returned invalid PNG signature" };
          }
          const hdr = readPngHeader(bytes);
          renderDims = `${hdr.width}x${hdr.height} (GET)`;
        } else {
          const rpcPng = await fetch(`${origin}/agent/${sid}/rpc`, {
            method: "POST",
            headers,
            body: JSON.stringify({ v: 1, id: "qa-png", cmd: "render.png", params: { scale: 1 } }),
            signal: AbortSignal.timeout(15000),
          });
          if (rpcPng.status !== 200) {
            return { status: "fail", message: `render.png failed (GET ${pngRes.status}, RPC ${rpcPng.status})` };
          }
          const j = (await rpcPng.json()) as { result?: { png_base64?: string } };
          if (!j?.result?.png_base64) {
            return { status: "fail", message: "render.png RPC reply missing result.png_base64" };
          }
          const bytes = new Uint8Array(Buffer.from(j.result.png_base64, "base64"));
          const hdr = readPngHeader(bytes);
          renderDims = `${hdr.width}x${hdr.height} (RPC)`;
        }

        // 4) Revoke and confirm 401/404/410 on replay
        if (mode === "hook") {
          await callDebugHook(page, ["revokeAgentSession", "closeAgentSession"], [sid]);
        } else if (mode === "ui") {
          await clickFirst(page, ['[data-action="revoke-agent"]', '[aria-label*="Revoke" i]', "button"], "revoke");
        } else if (probeWs) {
          probeWs.send(JSON.stringify({ type: "revoke" }));
          probeWs.close();
          probeWs = null;
        }
        await Bun.sleep(200);

        const [afterRpc, afterMcp] = await Promise.all([
          fetch(`${origin}/agent/${sid}/rpc`, {
            method: "POST",
            headers,
            body: JSON.stringify({ v: 1, id: "qa-after", cmd: "doc.get", params: {} }),
            signal: AbortSignal.timeout(5000),
          }),
          fetch(`${origin}/agent/${sid}/mcp`, {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
            signal: AbortSignal.timeout(5000),
          }),
        ]);
        const revokedCodes = new Set([401, 404, 410]);
        if (!revokedCodes.has(afterRpc.status) || !revokedCodes.has(afterMcp.status)) {
          return {
            status: "fail",
            message: `Revoked session still accepted! rpc=${afterRpc.status}, mcp=${afterMcp.status} (expected 401/404/410)`,
          };
        }

        // Ensure raw token never leaked into browser console.
        const leakedConsole = [...page.hygiene.consoleErrors, ...page.hygiene.consoleWarnings].some((l) =>
          l.includes(token),
        );
        if (leakedConsole) {
          return { status: "fail", message: "Raw bda_ agent token leaked into browser console!" };
        }

        return {
          status: "pass",
          message: `Agent RPC + MCP + render.png (${renderDims}) + revoke (rpc=${afterRpc.status}, mcp=${afterMcp.status}) OK [mode=${mode}]`,
          detail: { mode, renderDims, revokeRpcStatus: afterRpc.status, revokeMcpStatus: afterMcp.status },
        };
      } finally {
        try {
          probeWs?.close();
        } catch {
          // ignore
        }
        await page.close();
      }
    });
  }

  const pass = checks.filter((c) => c.status === "pass").length;
  const fail = checks.filter((c) => c.status === "fail").length;
  const skip = checks.filter((c) => c.status === "skip").length;

  const report: E2eReport = {
    schema: "bd-ui-audit-e2e/v1",
    timestamp: new Date().toISOString(),
    url: opts.url,
    passed: fail === 0,
    counts: { pass, fail, skip, total: checks.length },
    checks,
    durationMs: Math.round(performance.now() - tStart),
  };

  if (opts.outDir) {
    const dir = resolve(opts.outDir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "e2e.json"), JSON.stringify(report, null, 2));
  }
  return report;
}

export function formatE2eSummary(r: E2eReport): string {
  const lines = r.checks.map(
    (c) => `  [${c.status.toUpperCase().padEnd(4)}] ${c.id.padEnd(26)} (${c.durationMs}ms) ${c.message}`,
  );
  lines.push(`E2E: ${r.passed ? "PASS" : "FAIL"} (${r.counts.pass} pass, ${r.counts.fail} fail, ${r.counts.skip} skip)`);
  return lines.join("\n");
}