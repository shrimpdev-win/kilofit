import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/controls.css";
import "./styles/app.css";
import "./styles/feedback.css";
import App from "./App";
import { applyAppearance, readInitialAppearance } from "./appearance";
import { createTranslator, resolveLocale } from "./lib/i18n";

const initial = readInitialAppearance();
applyAppearance(initial, window.matchMedia("(prefers-color-scheme: dark)").matches);
// Use the cached language for the first paint, before the backend settings arrive.
const locale = resolveLocale(initial.locale);
document.documentElement.lang = locale;
document.title = createTranslator(locale)("app.title");
createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
