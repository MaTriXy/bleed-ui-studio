// Optional Playwright WebKit adapter implementing the same AuditBrowser / AuditPage
// contract as cdp.ts. Resolves cached playwright-core@1.66.1 with zero downloads.

import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import {
  type AuditBrowser,
  type AuditPage,
  type HygieneLog,
  type KeyOpts,
  MOD_ALT,
  MOD_CTRL,
  MOD_META,
  MOD_SHIFT,
  type MouseOpts,
  type NewPageOptions,
  type Viewport,
  createHygieneLog,
  isIgnoredOfflineUrl,
  recordDiagnostic,
  registerCleanup,
} from "./cdp.ts";

interface PwModule {
  webkit: {
    launch(opts: { headless: boolean }): Promise<PwBrowser>;
  };
}

interface PwBrowser {
  version(): string;
  newContext(opts?: Record<string, unknown>): Promise<PwContext>;
  close(): Promise<void>;
}

interface PwContext {
  newPage(): Promise<PwPage>;
  setOffline(offline: boolean): Promise<void>;
  close(): Promise<void>;
}

interface PwPage {
  on(event: string, fn: (...args: any[]) => void): void;
  addInitScript(script: string): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  emulateMedia(opts: { colorScheme?: "dark" | "light" }): Promise<void>;
  goto(url: string, opts?: { timeout?: number; waitUntil?: "load" | "domcontentloaded" }): Promise<unknown>;
  evaluate<T>(fnOrExpr: string): Promise<T>;
  screenshot(opts?: { type?: "png"; animations?: "allow" | "disabled" }): Promise<Buffer>;
  setInputFiles(selector: string, files: string | string[]): Promise<void>;
  mouse: {
    move(x: number, y: number, opts?: { steps?: number }): Promise<void>;
    down(opts?: { button?: "left" | "right" | "middle"; clickCount?: number }): Promise<void>;
    up(opts?: { button?: "left" | "right" | "middle"; clickCount?: number }): Promise<void>;
    click(x: number, y: number, opts?: { button?: "left" | "right" | "middle"; clickCount?: number }): Promise<void>;
    wheel(dx: number, dy: number): Promise<void>;
  };
  keyboard: {
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
    press(key: string): Promise<void>;
    insertText(text: string): Promise<void>;
  };
  close(): Promise<void>;
}

async function loadPlaywrightCore(): Promise<PwModule> {
  const candidates: string[] = [];
  if (process.env.PLAYWRIGHT_CORE_PATH) {
    candidates.push(process.env.PLAYWRIGHT_CORE_PATH);
  }
  try {
    const mod = (await import("playwright-core")) as unknown as PwModule;
    if (mod?.webkit) return mod;
  } catch {
    // fall through to Bun cache
  }
  const cacheDir = join(homedir(), ".bun", "install", "cache");
  const preferred = join(cacheDir, "playwright-core@1.66.1@@@1", "index.mjs");
  candidates.push(preferred);
  if (existsSync(cacheDir)) {
    const entries = readdirSync(cacheDir)
      .filter((n) => n.startsWith("playwright-core@"))
      .sort()
      .reverse();
    for (const e of entries) {
      const p = join(cacheDir, e, "index.mjs");
      if (!candidates.includes(p)) candidates.push(p);
    }
  }
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    const mod = (await import(p)) as unknown as PwModule & { default?: PwModule };
    const resolved = mod.webkit ? mod : mod.default;
    if (resolved?.webkit) return resolved;
  }
  throw new Error(
    `--webkit requires playwright-core (checked node_modules and ${preferred}). Set PLAYWRIGHT_CORE_PATH to override.`,
  );
}

function modifierNames(mods = 0): string[] {
  const out: string[] = [];
  if (mods & MOD_ALT) out.push("Alt");
  if (mods & MOD_CTRL) out.push("Control");
  if (mods & MOD_META) out.push("Meta");
  if (mods & MOD_SHIFT) out.push("Shift");
  return out;
}

class WebKitPage implements AuditPage {
  readonly engine = "webkit" as const;
  readonly supportsLayoutShiftObserver = false;
  readonly hygiene: HygieneLog = createHygieneLog();
  private closed = false;

  constructor(
    private page: PwPage,
    private ctx: PwContext,
    private ownsCtx: boolean,
    private opts: NewPageOptions,
  ) {
    const offline = opts.offline ?? false;
    const ignoreFavicon = opts.ignoreFavicon ?? true;

    page.on("console", (msg: { type(): string; text(): string }) => {
      const t = msg.type();
      if (t === "error") recordDiagnostic(this.hygiene, msg.text(), "error");
      else if (t === "warning") recordDiagnostic(this.hygiene, msg.text(), "warn");
    });
    page.on("pageerror", (err: Error) => {
      recordDiagnostic(this.hygiene, err?.stack || err?.message || String(err), "exception");
    });
    page.on("request", (req: { url(): string }) => {
      if (opts.captureRequestUrls && this.hygiene.requestUrls.length < 2000) {
        this.hygiene.requestUrls.push(req.url());
      }
    });
    page.on("response", (res: { status(): number; statusText(): string; url(): string; request(): { method(): string; resourceType(): string } }) => {
      const status = res.status();
      const url = res.url();
      if (status < 400) return;
      if (ignoreFavicon && /\/favicon\.ico(\?|$)/.test(url) && status === 404) return;
      if (offline && isIgnoredOfflineUrl(url)) return;
      this.hygiene.failedRequests.push({
        url,
        method: res.request().method(),
        status,
        reason: `HTTP ${status} ${res.statusText()}`.trim(),
        resourceType: res.request().resourceType(),
      });
    });
    page.on("requestfailed", (req: { url(): string; method(): string; resourceType(): string; failure(): { errorText?: string } | null }) => {
      const url = req.url();
      const reason = req.failure()?.errorText ?? "requestfailed";
      if (/cancelled|aborted/i.test(reason)) return;
      if (ignoreFavicon && /\/favicon\.ico(\?|$)/.test(url)) return;
      if (offline && isIgnoredOfflineUrl(url)) return;
      this.hygiene.failedRequests.push({
        url,
        method: req.method(),
        reason,
        resourceType: req.resourceType(),
      });
    });
    if (opts.captureWs) {
      page.on("websocket", (ws: { url(): string; on(e: string, fn: (d: { payload: string | Buffer }) => void): void }) => {
        const url = ws.url();
        if (opts.captureRequestUrls) this.hygiene.requestUrls.push(url);
        const rec = (dir: "sent" | "recv") => (d: { payload: string | Buffer }) => {
          if (this.hygiene.wsFrames.length >= 2000) return;
          const isBuf = typeof d.payload !== "string";
          this.hygiene.wsFrames.push({
            url,
            dir,
            opcode: isBuf ? 2 : 1,
            payload: isBuf ? Buffer.from(d.payload).toString("base64") : String(d.payload),
            ts: Date.now(),
          });
        };
        ws.on("framesent", rec("sent"));
        ws.on("framereceived", rec("recv"));
      });
    }
  }

  resetHygiene(): void {
    this.hygiene.consoleErrors.length = 0;
    this.hygiene.consoleWarnings.length = 0;
    this.hygiene.exceptions.length = 0;
    this.hygiene.wasmTraps.length = 0;
    this.hygiene.gpuErrors.length = 0;
    this.hygiene.failedRequests.length = 0;
    this.hygiene.requestUrls.length = 0;
    this.hygiene.wsFrames.length = 0;
  }

  async addInitScript(source: string): Promise<void> {
    await this.page.addInitScript(source);
  }

  async setViewport(width: number, height: number, _dpr: number): Promise<void> {
    await this.page.setViewportSize({ width: Math.round(width), height: Math.round(height) });
  }

  async setColorScheme(theme: "dark" | "light"): Promise<void> {
    await this.page.emulateMedia({ colorScheme: theme });
  }

  async setOffline(offline: boolean): Promise<void> {
    await this.ctx.setOffline(offline);
  }

  async goto(
    url: string,
    opts: { timeoutMs?: number; waitUntil?: "load" | "domcontentloaded" } = {},
  ): Promise<void> {
    await this.page.goto(url, {
      timeout: opts.timeoutMs ?? 15000,
      waitUntil: opts.waitUntil ?? "load",
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    return await this.page.evaluate<T>(expression);
  }

  async screenshot(): Promise<Uint8Array> {
    const buf = await this.page.screenshot({ type: "png" });
    return new Uint8Array(buf);
  }

  private async withMods<T>(mods: number | undefined, fn: () => Promise<T>): Promise<T> {
    const names = modifierNames(mods);
    for (const n of names) await this.page.keyboard.down(n);
    try {
      return await fn();
    } finally {
      for (const n of names.reverse()) await this.page.keyboard.up(n);
    }
  }

  async mouseMove(x: number, y: number): Promise<void> {
    await this.page.mouse.move(x, y);
  }

  async mouseDown(x: number, y: number, opts: MouseOpts = {}): Promise<void> {
    await this.page.mouse.move(x, y);
    await this.withMods(opts.modifiers, () =>
      this.page.mouse.down({ button: opts.button ?? "left", clickCount: opts.clickCount ?? 1 }),
    );
  }

  async mouseUp(x: number, y: number, opts: MouseOpts = {}): Promise<void> {
    await this.page.mouse.move(x, y);
    await this.withMods(opts.modifiers, () =>
      this.page.mouse.up({ button: opts.button ?? "left", clickCount: opts.clickCount ?? 1 }),
    );
  }

  async click(x: number, y: number, opts: MouseOpts = {}): Promise<void> {
    await this.withMods(opts.modifiers, () =>
      this.page.mouse.click(x, y, {
        button: opts.button ?? "left",
        clickCount: opts.clickCount ?? 1,
      }),
    );
  }

  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    steps = 8,
    opts: { button?: "left" | "right" | "middle"; modifiers?: number } = {},
  ): Promise<void> {
    const button = opts.button ?? "left";
    await this.withMods(opts.modifiers, async () => {
      await this.page.mouse.move(from.x, from.y);
      await this.page.mouse.down({ button });
      await this.page.mouse.move(to.x, to.y, { steps: Math.max(1, steps) });
      await this.page.mouse.up({ button });
    });
  }

  async wheel(x: number, y: number, deltaX: number, deltaY: number, modifiers = 0): Promise<void> {
    await this.page.mouse.move(x, y);
    await this.withMods(modifiers, () => this.page.mouse.wheel(deltaX, deltaY));
  }

  async keyPress(key: string, opts: KeyOpts = {}): Promise<void> {
    const names = modifierNames(opts.modifiers);
    const k = key === " " ? "Space" : key;
    const combo = names.length > 0 ? `${names.join("+")}+${k}` : k;
    await this.page.keyboard.press(combo);
  }

  async insertText(text: string): Promise<void> {
    await this.page.keyboard.insertText(text);
  }

  async dropFile(selector: string, filePath: string, mime = "image/png"): Promise<boolean> {
    const inputId = `__bd_audit_drop_${Date.now()}`;
    await this.eval(`(() => {
      const inp = document.createElement("input");
      inp.type = "file";
      inp.id = ${JSON.stringify(inputId)};
      inp.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;pointer-events:none";
      document.body.appendChild(inp);
    })()`);
    try {
      await this.page.setInputFiles(`#${inputId}`, filePath);
      const name = basename(filePath);
      return await this.eval<boolean>(`(() => {
        const inp = document.getElementById(${JSON.stringify(inputId)});
        const raw = inp && inp.files && inp.files[0];
        if (!raw) return false;
        const file = raw.type ? raw : new File([raw], ${JSON.stringify(name)}, { type: ${JSON.stringify(mime)} });
        const dt = new DataTransfer();
        dt.items.add(file);
        const target = document.querySelector(${JSON.stringify(selector)}) || document.body;
        const r = target.getBoundingClientRect();
        for (const t of ["dragenter", "dragover", "drop"]) {
          target.dispatchEvent(new DragEvent(t, {
            bubbles: true, cancelable: true, dataTransfer: dt,
            clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
          }));
        }
        return true;
      })()`);
    } finally {
      await this.eval(`document.getElementById(${JSON.stringify(inputId)})?.remove()`).catch(() => {});
    }
  }

  async getMetrics(): Promise<Record<string, number>> {
    return {};
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.page.close().catch(() => {});
    if (this.ownsCtx) await this.ctx.close().catch(() => {});
  }
}

export async function launchWebKit(): Promise<AuditBrowser> {
  const pw = await loadPlaywrightCore();
  const browser = await pw.webkit.launch({ headless: true });
  const contexts = new Map<string, PwContext>();
  let nextCtx = 1;
  let defaultCtx: PwContext | null = null;
  let defaultDpr = 2;
  let closing = false;

  const asyncClose = async () => {
    if (closing) return;
    closing = true;
    unregister();
    await browser.close().catch(() => {});
  };

  const unregister = registerCleanup({
    asyncClose,
    syncKill: () => {
      browser.close().catch(() => {});
    },
  });

  return {
    engine: "webkit",
    version: browser.version(),
    profile: "webkit",
    async newContext(opts?: { viewport?: Viewport; dpr?: number }) {
      const id = `wk-ctx-${nextCtx++}`;
      const ctx = await browser.newContext({
        viewport: opts?.viewport ?? { width: 1440, height: 900 },
        deviceScaleFactor: opts?.dpr ?? 2,
      });
      contexts.set(id, ctx);
      return id;
    },
    async closeContext(contextId: string) {
      const ctx = contexts.get(contextId);
      contexts.delete(contextId);
      if (ctx) await ctx.close().catch(() => {});
    },
    async newPage(opts: NewPageOptions = {}) {
      const vp = opts.viewport ?? { width: 1440, height: 900 };
      const dpr = opts.dpr ?? 2;
      if (opts.contextId) {
        const ctx = contexts.get(opts.contextId);
        if (!ctx) throw new Error(`Unknown WebKit context ${opts.contextId}`);
        const page = await ctx.newPage();
        await page.setViewportSize(vp);
        return new WebKitPage(page, ctx, false, opts);
      }
      if (!defaultCtx || defaultDpr !== dpr) {
        const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: dpr });
        if (!defaultCtx) {
          defaultCtx = ctx;
          defaultDpr = dpr;
          const page = await ctx.newPage();
          return new WebKitPage(page, ctx, false, opts);
        }
        const page = await ctx.newPage();
        return new WebKitPage(page, ctx, true, opts);
      }
      const page = await defaultCtx.newPage();
      await page.setViewportSize(vp);
      return new WebKitPage(page, defaultCtx, false, opts);
    },
    close: asyncClose,
  };
}