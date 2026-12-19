import { nativeBackend } from "./nativeBackend";
import type { Backend } from "./types";
import { koT } from "./i18n";

export const isNative = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function browserStorage() {
  try { return window.localStorage; } catch { return undefined; }
}

async function loadBrowser() {
  const { createMockBackend } = await import("./mockBackend");
  const flags = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
  return createMockBackend({
    empty: flags.get("empty") === "1",
    storage: browserStorage(),
    estimateFailures: flags.get("estimateError") === "1" ? ["sample-4"] : [],
    readOnly: flags.get("readonly") === "1",
  });
}
let browser: ReturnType<typeof loadBrowser> | undefined;
function getBrowser() {
  return browser ??= loadBrowser().catch(error => { browser = undefined; throw error; });
}

function browserBackend(): Backend {
  const methods = (Object.keys(nativeBackend) as (keyof Backend)[]).map(method => [
    method, async (...args: unknown[]) => {
      const api = await getBrowser();
      return Reflect.apply(api[method], api, args);
    },
  ]);
  return Object.fromEntries(methods) as Backend;
}
export const backend = isNative ? nativeBackend : browserBackend();

export async function importBrowserFiles(queueId: string, files: File[]) {
  if (isNative) throw Object.assign(Error(koT("errors.dropInWindow")), { code: "dropInWindow" });
  return (await getBrowser()).importFiles(queueId, files);
}
