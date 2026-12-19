import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

afterEach(cleanup);
if (!window.matchMedia) {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: (media: string) => ({
    matches: false, media, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: () => true,
  }) });
}

// jsdom reports en-US; the app's own default (and these tests' wording) is Korean.
Object.defineProperty(window.navigator, "language", { configurable: true, get: () => "ko-KR" });
Object.defineProperty(window.navigator, "languages", { configurable: true, get: () => ["ko-KR", "ko"] });
