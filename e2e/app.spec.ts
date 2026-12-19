import { test, expect, type Page, type Locator } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const runButton = (page: Page) => page.getByRole("button", { name: /^\d+장 일괄 변환$/ });
// With nothing queued the run button explains what to do instead of offering "0장 일괄 변환".
const emptyRunButton = (page: Page) => page.getByRole("button", { name: "변환할 사진을 추가하세요", exact: true });
const quick = (page: Page) => page.getByRole("combobox", { name: "프리셋 빠른 선택" });
const compareButton = (page: Page) => page.getByRole("button", { name: "크게 비교", exact: true });
const compareDialog = (page: Page) => page.getByRole("dialog", { name: "크게 비교" });
const divider = (dialog: Locator) => dialog.getByRole("slider", { name: "전·후 분할 위치" });
const openList = (page: Page) => page.getByRole("listbox");
/** The list fades in; colours and positions are only final once that has ended. */
const settled = (list: Locator) => list.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)).then(() => undefined));
async function openSelect(trigger: Locator) {
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const list = openList(trigger.page());
  await expect(list).toBeVisible();
  await settled(list);
  return list;
}
async function choose(trigger: Locator, value: string) {
  const list = await openSelect(trigger);
  await list.locator(`[data-value="${value}"]`).click();
  await expect(list).toHaveCount(0);
  await expect(trigger).toHaveAttribute("data-value", value);
}
/** Counts the presets offered by the quick select ("직접 설정" is not one). */
async function expectQuickPresets(page: Page, count: number) {
  const list = await openSelect(quick(page));
  await expect(list.locator('[role="option"]:not([data-value=""])')).toHaveCount(count);
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
}
/** Theme segment buttons replaced the old native select. */
const setTheme = async (page: Page, mode: string) => {
  const button = page.locator(`.wb-theme-seg [data-theme-option="${mode}"]`);
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
};
const ready = async (page: Page) => {
  await page.goto("/");
  await expect(runButton(page)).toBeEnabled();
  await expect(compareButton(page)).toBeEnabled();
};

async function checkResultHud(page: Page, label: "결과" | "결과 (예상)") {
  await compareButton(page).click();
  const dialog = compareDialog(page);
  await expect(divider(dialog)).toBeVisible();
  await expect(dialog.getByText(label, {exact: true})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(compareButton(page)).toBeFocused();
}

async function fullyVisible(button: Locator, width: number, height: number) {
  await expect(button).toBeVisible();
  const bounds = await button.boundingBox();
  expect(bounds).toBeTruthy();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.y).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(height + 1);
}

const palettes = [
  ["cobalt", "코발트 슬레이트"], ["terracotta", "테라코타 웜 스튜디오"], ["emerald", "에메랄드 세이지"],
  ["violet", "아이리스 바이올렛"], ["obsidian", "옵시디언 골드"],
];

for (const [width, height] of [[1280, 800], [960, 640], [640, 400], [1600, 920]]) {
  test(`워크벤치 ${width}×${height}에서 실행·메뉴·검색`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", entry => { if (entry.type() === "error") errors.push(entry.text()); });
    page.on("response", response => { if (response.status() >= 400) errors.push(response.url()); });
    await page.setViewportSize({ width, height });
    await ready(page);
    for (const theme of ["light", "dark"]) {
      await setTheme(page, theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await fullyVisible(runButton(page), width, height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({path: info.outputPath(`workbench-${width}-${theme}.png`)});
    }
    await page.keyboard.press("Control+f");
    await expect(page.getByRole("searchbox")).toBeFocused();
    await page.getByRole("searchbox").fill("no_such_filename");
    await expect(page.getByRole("button",{name:"필터 지우기"})).toBeVisible();
    await page.getByRole("searchbox").fill("");
    await page.getByRole("button",{name:"타일 보기",exact:true}).click();
    await expect(page.getByRole("grid",{name:"큰 썸네일"})).toBeVisible();
    await page.getByRole("button",{name:"표 보기",exact:true}).click();
    const grid = page.getByRole("grid",{name:"이미지 표"});
    await grid.focus();
    await page.keyboard.press("Space");
    await expect(runButton(page)).toHaveText(/17장/);
    await page.keyboard.press("Space");
    await expect(runButton(page)).toHaveText(/18장/);
    if (width < 1100) {
      await page.getByRole("button", {name:"필터와 프리셋 열기"}).click();
      await expect(page.getByRole("button", { name: "기본 복원" })).toBeVisible();
      await page.keyboard.press("Escape");
    }
    expect(errors).toEqual([]);
  });
}

test("팔레트 5종과 시스템 테마, 선택 메뉴의 배경 표시", async ({page}) => {
  test.setTimeout(120_000);
  await ready(page);
  for (const [id, name] of palettes) {
    await page.getByRole("button", {name, exact:true}).click();
    await expect(page.locator("html")).toHaveAttribute("data-palette", id);
    for (const mode of ["dark", "light"]) {
      await setTheme(page, mode);
      await expect(page.locator("html")).toHaveAttribute("data-theme",mode);
      if (mode === "light") {
        const ratio = await page.locator('[data-filter="all"]').evaluate(node => {
          function luminance(el: Element) {
            const rgb = getComputedStyle(el).backgroundColor.match(/\d+/g)!.slice(0, 3).map(value => {
              const channel = Number(value) / 255;
              return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
            });
            return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
          }
          const selected = luminance(node), sidebar = luminance(node.closest("nav")!);
          return (Math.max(selected, sidebar) + 0.05) / (Math.min(selected, sidebar) + 0.05);
        });
        expect(ratio, id).toBeGreaterThan(1.25);
      }
      const contrast = await new AxeBuilder({page}).withRules(["color-contrast"]).analyze();
      expect(contrast.violations.map(v => v.nodes.map(n => n.target)), id + "/" + mode).toEqual([]);
      const selected = page.locator(".wb-nav-link[aria-pressed=true], .wb-preset.is-active, .wb-preset-main[aria-pressed=true]");
      expect(await selected.count()).toBeGreaterThanOrEqual(2);
      const stripes = await selected.evaluateAll(nodes => nodes.filter(node =>
        [null, "::before", "::after"].some(pseudo => {
          const style = getComputedStyle(node, pseudo);
          return style.boxShadow.includes("inset") || parseFloat(style.borderLeftWidth) > 0;
        })).length);
      expect(stripes, id + "/" + mode).toBe(0);
    }
  }
  const accent = await page.locator("html").evaluate(el => getComputedStyle(el).getPropertyValue("--pb-color-accent").trim().toUpperCase());
  expect(accent).toBe("#7A5F00");
  await setTheme(page, "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-palette","obsidian");
  await expect(page.locator("html")).toHaveAttribute("data-theme","dark");
  await setTheme(page, "system");
  await page.emulateMedia({colorScheme:"light"});
  await expect(page.locator("html")).toHaveAttribute("data-theme","light");
  await page.emulateMedia({colorScheme:"dark"});
  await expect(page.locator("html")).toHaveAttribute("data-theme","dark");
});

test("외부 스크립트가 로드되기 전에는 시스템 테마, 첫 렌더에는 저장된 테마를 쓴다", async ({page}) => {
  await page.emulateMedia({colorScheme:"dark"});
  await page.route("**/assets/*.js", route => route.abort());
  await page.goto("/");
  await expect(page.locator("script:not([src])")).toHaveCount(0);
  expect(await page.locator("html").getAttribute("data-theme")).toBeNull();
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await expect(page.locator("html")).toHaveCSS("background-color", "rgb(21, 25, 34)");
  await page.evaluate(() => localStorage.setItem("imagefit.settings", JSON.stringify({
    v:1, revision:1, themeMode:"dark", colorPalette:"violet", defaultOutputFolder:null, appShortcuts:{},
  })));
  await page.unroute("**/assets/*.js");
  await page.emulateMedia({colorScheme:"light"});
  await page.route(url => url.pathname === "/", async route => {
    const response = await route.fetch();
    await route.fulfill({response, headers:{...response.headers(), "content-security-policy":"script-src 'self'"}});
  });
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (!document.getElementById("root")?.firstElementChild) return;
      const {theme, palette} = document.documentElement.dataset;
      document.documentElement.dataset.firstAppearance = theme + "/" + palette;
      observer.disconnect();
    });
    observer.observe(document, {subtree:true, childList:true});
  });
  await page.reload();
  await expect(runButton(page)).toBeEnabled();
  await expect(page.locator("html")).toHaveAttribute("data-first-appearance", "dark/violet");
});

test("내장 프리셋 편집·삭제·복원과 사용자 프리셋 관리", async ({page}) => {
  await ready(page);
  const restore = page.getByRole("button", {name:"기본 복원", exact:true});
  await expect(restore).toBeDisabled();
  await expectQuickPresets(page, 6);
  const original = "웹·블로그 최적화";
  await page.getByRole("button", {name:original + " 편집",exact:true}).click();
  let editor = page.getByRole("dialog", {name:"프리셋 편집"});
  await editor.getByRole("textbox", {name:"이름",exact:true}).fill("블로그 수정");
  await editor.getByRole("button", {name:"저장",exact:true}).click();
  await expect(restore).toBeEnabled();
  await page.getByRole("button", {name:"블로그 수정 편집"}).click();
  await editor.getByRole("button", {name:"삭제",exact:true}).click();
  await page.getByRole("dialog", {name:"프리셋 삭제"}).getByRole("button", {name:"삭제",exact:true}).click();
  await expect(page.locator('[data-preset-id="P2"]')).toBeFocused();
  await expectQuickPresets(page, 5);
  await page.getByRole("button", {name:"새 프리셋",exact:true}).click();
  editor = page.getByRole("dialog", {name:"새 프리셋"});
  await editor.getByRole("textbox", {name:"이름",exact:true}).fill("납품 사진");
  await editor.getByRole("button", {name:"저장",exact:true}).click();
  await page.getByRole("button", {name:"납품 사진 메뉴"}).click();
  await page.getByRole("button", {name:"복제",exact:true}).click();
  await expectQuickPresets(page, 7);
  await restore.click();
  const confirmation = page.getByRole("dialog", {name:"내장 프리셋 기본 복원"});
  await expect(confirmation).toHaveAccessibleDescription(/수정한 내장 프리셋을 기본값으로/);
  await confirmation.getByRole("button", {name:"취소", exact:true}).click();
  await expectQuickPresets(page, 7);
  await restore.click();
  await confirmation.getByRole("button", {name:"복원", exact:true}).click();
  await expectQuickPresets(page, 8);
  await expect(restore).toBeDisabled();
  await page.reload();
  await expectQuickPresets(page, 8);
  await page.getByRole("button", {name:original + " 메뉴"}).click();
  await page.getByRole("button", {name:"삭제",exact:true}).click();
  await page.getByRole("dialog", {name:"프리셋 삭제"}).getByRole("button", {name:"삭제",exact:true}).click();
  await expect(page.locator('[data-preset-id="P2"]')).toBeFocused();
  await expectQuickPresets(page, 7);
});

test("예상 비교, 실행 결과와 실패만 재시도", async ({page}, info) => {
  test.setTimeout(120_000);
  await ready(page);
  await checkResultHud(page, "결과 (예상)");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("progressbar")).toBeVisible();
  await page.screenshot({path:info.outputPath("in-progress.png")});
  const retry = page.getByRole("button", {name:"실패만 재시도"});
  await expect(retry).toBeVisible({timeout:90_000});
  await page.screenshot({path:info.outputPath("partial-failure.png")});
  const total = (await runButton(page).innerText()).match(/\d+/)![0];
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(page.getByText(`완료 · ${total}/${total}장`, {exact:true})).toBeVisible();
  await checkResultHud(page, "결과");
  const status = page.getByRole("status", {name:"일괄 변환 알림"});
  await expect(status).toContainText(`일괄 변환 완료. 전체 ${total}장 중 ${total}장 저장`);
  await choose(quick(page), "P2");
  const first = page.locator("#queue-row-sample-1");
  await expect(first.getByTitle("이전 설정으로 저장됨")).toBeVisible();
  await expect(first).toContainText("860×645");
  await checkResultHud(page, "결과 (예상)");
  await page.getByRole("button", {name:"타일 보기",exact:true}).click();
  await expect(first.getByTitle("이전 설정으로 저장됨")).toBeVisible();
  await choose(quick(page), "P1");
  await expect(first.getByTitle("이전 설정으로 저장됨")).toHaveCount(0);
  await checkResultHud(page, "결과");
});

async function checkAccessibility(page: Page) {
  const result = await new AxeBuilder({page}).analyze();
  expect(result.violations.map(v => ({id:v.id, nodes:v.nodes.map(n=>({target:n.target,reason:n.failureSummary}))}))).toEqual([]);
}

test("두 설정 탭에는 비교 이미지가 없고 행·타일에서 보이는 순서대로 크게 비교한다", async ({page}) => {
  await ready(page);
  const tabs = page.getByRole("tablist", {name:"설정 탭"});
  await expect(tabs.getByRole("tab")).toHaveText(["변환 설정", "출력 규칙"]);
  await expect(page.getByRole("tabpanel").getByText("포맷과 용량", {exact:true})).toBeVisible();
  await expect(page.getByRole("tabpanel").locator("img, canvas")).toHaveCount(0);
  await expect(page.getByRole("slider", {name:"전·후 분할 위치"})).toHaveCount(0);
  await tabs.getByRole("tab", {name:"출력 규칙"}).click();
  await expect(page.getByRole("tabpanel").getByText("저장 위치", {exact:true})).toBeVisible();

  await page.getByRole("searchbox").fill("제주_");
  const first = page.getByText("제주_해안도로.jpg", {exact:true});
  await page.getByRole("grid").getByText("제주_해안도로.jpg", {exact:true}).dblclick();
  const dialog = compareDialog(page);
  await expect(dialog.getByText("제주_해안도로.jpg", {exact:true})).toBeVisible();
  await expect(dialog.getByRole("button", {name:"이전 사진"})).toBeDisabled();
  await dialog.getByRole("button", {name:"닫기", exact:true}).focus();
  await page.keyboard.press("PageDown");
  await expect(dialog.getByText("제주_노을_등대.jpg", {exact:true})).toBeVisible();
  await page.keyboard.press("PageUp");
  await expect(dialog.getByText("제주_해안도로.jpg", {exact:true})).toBeVisible();
  await dialog.getByRole("button", {name:"다음 사진"}).click();
  await expect(dialog.getByText("제주_노을_등대.jpg", {exact:true})).toBeVisible();
  await expect(dialog.getByRole("button", {name:"다음 사진"})).toBeDisabled();
  await dialog.getByRole("button", {name:"이전 사진"}).click();
  await expect(dialog.getByText("제주_해안도로.jpg", {exact:true})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("grid")).toBeFocused();
  await page.getByRole("button", {name:"타일 보기", exact:true}).click();
  await page.getByRole("grid", {name:"큰 썸네일"}).getByText("제주_노을_등대.jpg", {exact:true}).dblclick();
  await expect(dialog.getByText("제주_노을_등대.jpg", {exact:true})).toBeVisible();
  await page.mouse.click(2, 2);
  await expect(dialog).toHaveCount(0);
  await expect(first).toBeVisible();
});

test("대형 비교에서 분할·배율·동기 이동과 포맷·품질·목표 용량을 조절한다", async ({page}, info) => {
  test.setTimeout(120_000);
  const errors = collectErrors(page);
  await ready(page);
  await compareButton(page).click();
  const dialog = compareDialog(page);
  const split = divider(dialog);
  const viewport = dialog.getByTestId("compare-viewport");
  const original = viewport.locator('img[data-side="before"]');
  const result = viewport.locator('img[data-side="after"]');
  await expect(split).toBeVisible();
  const bounds = (await viewport.boundingBox())!;
  expect(bounds.width).toBeGreaterThan(850);
  expect(bounds.height).toBeGreaterThan(400);
  await expect(dialog.getByText("원본", {exact:true})).toBeVisible();
  await expect(dialog.getByText("결과 (예상)", {exact:true})).toBeVisible();
  await checkAccessibility(page);
  await expect(dialog.getByRole("button", {name:"맞춤", exact:true})).toHaveAttribute("aria-pressed","true");
  await split.focus();
  const initial = Number(await split.getAttribute("aria-valuenow"));
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => Number(await split.getAttribute("aria-valuenow"))).toBeGreaterThan(initial);
  const x = Number(await split.getAttribute("aria-valuenow")) / 100;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + bounds.width*x, y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width*.7, y, {steps:5});
  await page.mouse.up();
  await expect.poll(async () => Number(await split.getAttribute("aria-valuenow"))).toBeGreaterThan(64);

  const fitBox = (await original.boundingBox())!;
  await dialog.getByRole("button", {name:"100%", exact:true}).click();
  await expect(viewport).toHaveAttribute("data-zoom","1");
  await viewport.hover({position:{x:70,y:70}});
  await page.mouse.wheel(0,-140);
  await expect(dialog.getByRole("button", {name:"200%", exact:true})).toHaveAttribute("aria-pressed","true");
  const base = (await original.boundingBox())!, right = (await result.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width*.23, y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width*.23 + 60, y + 35, {steps:6});
  await page.mouse.up();
  const moved = (await original.boundingBox())!, other = (await result.boundingBox())!;
  expect(moved.width).toBeGreaterThan(fitBox.width);
  expect(Math.abs(moved.x - base.x)).toBeGreaterThan(10);
  expect(Math.abs(moved.y - base.y)).toBeGreaterThan(10);
  expect(other.x-right.x).toBeCloseTo(moved.x-base.x,0);
  expect(other.y-right.y).toBeCloseTo(moved.y-base.y,0);
  await page.keyboard.press("0");
  await expect(viewport).toHaveAttribute("data-zoom","fit");
  const reset = (await original.boundingBox())!;
  expect(reset.x).toBeCloseTo(fitBox.x,0);
  expect(reset.y).toBeCloseTo(fitBox.y,0);
  await page.keyboard.press("1");
  await expect(viewport).toHaveAttribute("data-zoom","1");
  await page.keyboard.press("2");
  await expect(viewport).toHaveAttribute("data-zoom","2");
  await dialog.getByRole("button", {name:"맞춤", exact:true}).click();

  const format = dialog.getByRole("combobox",{name:"출력 포맷"});
  await choose(format, "jpeg");
  const quality = dialog.getByRole("slider",{name:"품질",exact:true});
  await expect(quality).toHaveAttribute("min","1");
  await expect(quality).toHaveAttribute("max","100");
  await expect(split).toBeVisible();
  const beforeQualityChange = await result.getAttribute("src");
  await quality.press("End");
  await expect(quality).toHaveValue("100");
  await expect(split).toBeVisible();
  await expect(result).not.toHaveAttribute("src",beforeQualityChange!);
  await expect(dialog.getByText("결과 (예상)",{exact:true})).toBeVisible();
  await page.screenshot({path:info.outputPath("compare-fit.png")});
  await choose(format, "png");
  await expect(dialog.getByText("무손실 인코딩", {exact:true})).toBeVisible();
  await choose(format, "jpeg");
  await choose(dialog.getByRole("combobox",{name:"압축 방식"}), "target");
  const target = dialog.getByRole("spinbutton",{name:"목표 용량 KB"});
  for (const [label, value] of [["300KB","300"],["500KB","500"],["1MB","1000"]]) {
    await dialog.getByRole("button",{name:label,exact:true}).click();
    await expect(target).toHaveValue(value);
  }
  await target.fill("450");
  await page.keyboard.press("Escape");
  await expect(compareButton(page)).toBeFocused();
  await expect(page.getByRole("spinbutton",{name:"목표 용량 KB"})).toHaveValue("450");
  expect(errors).toEqual([]);
});

test("640×400에서 비교 모달 조작부가 보이고 키보드·접근성 검사를 통과한다", async ({page}, info) => {
  await page.setViewportSize({width:640,height:400});
  await ready(page);
  await setTheme(page, "dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme","dark");
  await checkAccessibility(page);
  await compareButton(page).click();
  const dialog = compareDialog(page);
  await expect(divider(dialog)).toBeVisible();
  await fullyVisible(dialog,640,400);
  for (const name of ["이전 사진","다음 사진","맞춤","100%","200%","닫기"]) {
    await fullyVisible(dialog.getByRole("button",{name,exact:true}),640,400);
  }
  await fullyVisible(dialog.getByRole("slider",{name:"품질",exact:true}),640,400);
  await expect.poll(() => dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await checkAccessibility(page);
  await page.screenshot({path:info.outputPath("compare-640x400.png")});
  await dialog.getByRole("button",{name:"닫기",exact:true}).click();
  await expect(compareButton(page)).toBeFocused();
});

test("빈 큐에 실제 PNG를 드롭하고 같은 파일을 중복 제외한다", async ({page}) => {
  await page.goto("/?empty=1");
  await expect(page.getByRole("heading", {name:"사진이나 폴더를 끌어 놓으세요"})).toBeVisible();
  await expect(page.getByRole("button", {name:"크게 비교", exact:true, disabled:false})).toHaveCount(0);
  const transfer = await page.evaluateHandle(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 320;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#174a70";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), "image/png"));
    const files = new DataTransfer();
    files.items.add(new File([blob], "제출용 사진.png", {type:"image/png", lastModified: 1234}));
    return files;
  });
  await page.dispatchEvent("body", "dragenter", {dataTransfer:transfer});
  await expect(page.getByText("여기에 파일이나 폴더를 놓으세요")).toBeVisible();
  await page.dispatchEvent("body", "drop", {dataTransfer:transfer});
  await expect(page.getByRole("gridcell",{name:"제출용 사진.png",exact:true})).toBeVisible();
  await expect(runButton(page)).toHaveText(/1장 일괄 변환/);
  await page.dispatchEvent("body", "drop", {dataTransfer:transfer});
  await expect(page.getByRole("alert")).toContainText("중복 1장 제외");
  await transfer.dispose();
});

test("WebP의 세 압축 모드에서 전체 비우기로 체크 해제한 사진까지 제거한다", async ({page}) => {
  await ready(page);
  await expect(page.getByRole("group", {name:"용량 제어"}).getByRole("button")).toHaveText(["무손실", "목표 용량", "품질"]);
  await expect(page.getByRole("button", {name:"실행 옵션"})).toHaveCount(0);
  await page.getByRole("grid").press("Space");
  await expect(runButton(page)).toHaveText(/17장/);
  await page.getByRole("button", {name:"전체 비우기"}).click();
  await expect(page.getByRole("heading", {name:"사진이나 폴더를 끌어 놓으세요"})).toBeVisible();
  await expect(emptyRunButton(page)).toBeDisabled();
});

test("일시정지·재개 및 Esc 취소 확인", async ({page}) => {
  await ready(page);
  await runButton(page).click();
  await page.getByRole("button", {name:"일시정지",exact:true}).click();
  await expect(page.getByRole("button", {name:"재개",exact:true})).toBeVisible();
  await compareButton(page).click();
  const compare = compareDialog(page);
  await expect(compare.getByRole("combobox", {name:"출력 포맷"})).toBeDisabled();
  await expect(compare.getByRole("slider", {name:"품질",exact:true})).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.getByRole("button", {name:"재개",exact:true}).click();
  await page.keyboard.press("Escape");
  const dialog = page.getByRole("dialog",{name:"변환을 취소할까요?"});
  // The safe choice gets the initial focus (not the close ×), so Enter never stops a running batch by accident.
  await expect(dialog.getByRole("button",{name:"계속 변환",exact:true})).toBeFocused();
  await dialog.getByRole("button",{name:"변환 중지",exact:true}).click();
  await expect(page.getByText(/^취소됨 ·/)).toBeVisible();
  await expect(page.getByRole("status", {name:"일괄 변환 알림"})).toContainText("일괄 변환 취소. 전체");
  await expect(runButton(page)).toBeEnabled();
});

test("워크벤치·편집기·빈 화면 접근성", async ({page}, info) => {
  test.setTimeout(120_000);
  await ready(page);
  await checkAccessibility(page);
  await page.getByRole("button",{name:"새 프리셋",exact:true}).click();
  await checkAccessibility(page);
  await page.keyboard.press("Escape");
  await page.goto("/?empty=1");
  await expect(page.getByRole("heading", {name:"사진이나 폴더를 끌어 놓으세요"})).toBeVisible();
  await expect(page.getByRole("region", {name:"시작할 프리셋"}).getByRole("button")).toHaveCount(6);
  await expect(emptyRunButton(page)).toBeDisabled();
  await page.screenshot({path:info.outputPath("empty.png")});
  await checkAccessibility(page);
});


function collectErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", entry => { if (entry.type() === "error") errors.push(entry.text()); });
  page.on("response", response => { if (response.status() >= 400) errors.push(response.url()); });
  return errors;
}

test("예상 실패 항목을 표·인스펙터에 표시하고 합계에서 제외한다", async ({page}) => {
  const errors = collectErrors(page);
  await page.goto("/?estimateError=1");
  await expect(runButton(page)).toBeEnabled();
  const message = "이미지 처리에 필요한 메모리가 한도를 초과합니다.";
  const row = page.locator("#queue-row-sample-4");
  // The cell shows an icon and a short "실패"; the full reason is the tooltip and the screen-reader text.
  const failed = row.locator(".wb-estimate-error");
  await expect(failed).toBeVisible();
  await expect(failed).toHaveAttribute("title", message);
  await expect(failed).toContainText("예상 실패: " + message);
  await expect(row.getByRole("gridcell").filter({hasText:message})).toHaveCount(1);
  await expect(page.locator(".wb-queue-foot")).toContainText("예상 · 17/18장 기준 · 예상 실패 1장");
  await expect(page.locator(".ins-summary")).toContainText("예상 · 17/18장 기준 · 예상 실패 1장");
  await row.click();
  await expect(page.locator(".inspector").getByText("예상 실패: " + message)).toBeVisible();
  await expect(page.locator('[data-filter="warn"] .wb-count')).not.toHaveText("0");
  await checkAccessibility(page);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("새 버전 설정은 읽기 전용 안내를 띄우고 저장 동작을 막는다", async ({page}) => {
  const errors = collectErrors(page);
  await page.goto("/?readonly=1");
  await expect(runButton(page)).toBeEnabled();
  const notice = page.getByRole("status").filter({hasText:"새 버전에서 저장한 설정이라 읽기 전용으로 열었습니다. 프리셋과 설정 변경은 저장되지 않습니다."});
  await expect(notice).toBeVisible();
  await expect(page.getByRole("button", {name:"새 프리셋", exact:true})).toBeDisabled();
  await expect(page.getByRole("button", {name:"기본 복원", exact:true})).toBeDisabled();
  await expect(page.getByRole("button", {name:"웹·블로그 최적화 편집", exact:true})).toBeDisabled();
  await compareButton(page).click();
  const compare = compareDialog(page);
  await expect(compare.getByRole("combobox", {name:"출력 포맷"})).toBeDisabled();
  await expect(compare.getByRole("slider", {name:"품질",exact:true})).toBeDisabled();
  await page.keyboard.press("Escape");
  await choose(quick(page), "P2");
  for (const [id, name] of palettes.slice(1, 3)) {
    await page.getByRole("button", {name, exact:true}).click();
    await expect(page.locator("html")).toHaveAttribute("data-palette", id);
  }
  await setTheme(page, "dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(notice).toBeVisible();
  await checkAccessibility(page);
  await page.getByRole("button", {name:"읽기 전용 안내 닫기"}).click();
  await expect(notice).toHaveCount(0);
  expect(errors).toEqual([]);
});

// ── Stage 2: Fluent title bar and four display languages ──────────────────────────────

// Relative to the Playwright config folder (the project root).
const shots = (name: string) => `output/team/screenshots/${name}`;
const languages = [
  {id:"ko", code:"KO", trigger:"언어 KO", menu:"한국어", title:"딱맞춤 · KiloFit", tab:"변환 설정", preset:"웹·블로그 최적화", run:/^\d+장 일괄 변환$/, compare:"크게 비교", before:"원본", after:"결과 (예상)"},
  {id:"en", code:"EN", trigger:"Language EN", menu:"English", title:"KiloFit", tab:"Conversion", preset:"Web & Blog", run:/^Convert \d+ images$/, compare:"Compare large", before:"Original", after:"Result (estimate)"},
  {id:"ja", code:"JA", trigger:"言語 JA", menu:"日本語", title:"KiloFit", tab:"変換設定", preset:"Web・ブログ最適化", run:/^\d+枚を一括変換$/, compare:"大きく比較", before:"元画像", after:"結果 (予測)"},
  {id:"zh-CN", code:"ZH", trigger:"语言 ZH", menu:"简体中文", title:"KiloFit", tab:"转换设置", preset:"网页·博客优化", run:/^批量转换 \d+ 张$/, compare:"大图对比", before:"原图", after:"结果 (预估)"},
] as const;
type Language = typeof languages[number];

async function chooseLanguage(page: Page, from: Language, to: Language) {
  const trigger = page.getByRole("button", {name:from.trigger, exact:true});
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("menu").getByRole("menuitemradio", {name:to.menu}).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute("lang", to.id);
  await expect(page.getByRole("button", {name:to.trigger, exact:true})).toBeFocused();
}

/** Visible page text without the user's own file names and folder paths, which keep their original spelling. */
const textWithoutNames = (page: Page) => page.evaluate(() => {
  const paths = [...document.querySelectorAll(".wb-save-path")].map(node => node.textContent!.trim()).filter(Boolean);
  let text = document.body.innerText;
  for (const path of paths) text = text.split(path).join("");
  return text.replace(/[^\s·:()"']*\.(jpe?g|png|webp|avif)\b/gi, "");
});

test("타이틀바에는 파일/보기 메뉴와 select가 없고 640×400에서도 잘리지 않는다", async ({page}) => {
  for (const [width, height] of [[1280, 800], [640, 400]]) {
    await page.setViewportSize({width, height});
    await ready(page);
    const bar = page.locator(".wb-title");
    await expect(bar).toHaveCSS("height", "38px");
    await expect(bar.getByRole("button", {name:/^(파일|보기)$/})).toHaveCount(0);
    await expect(page.locator("select")).toHaveCount(0);
    await expect(page.getByRole("menubar")).toHaveCount(0);
    await expect(bar.locator("[data-palette-option]")).toHaveCount(5);
    await expect(bar.getByRole("group", {name:"테마"}).getByRole("button")).toHaveCount(3);
    const controls = bar.locator("[data-palette-option], [data-theme-option], .wb-lang, .wb-caption button, .wb-logo, .wb-window-title");
    for (const control of await controls.all()) await fullyVisible(control, width, height);
    const brand = await bar.locator(".wb-window-title").evaluate(el => el.scrollWidth <= el.clientWidth + 1);
    expect(brand, "wordmark is not clipped").toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    for (const caption of await bar.locator(".wb-caption button").all()) {
      const box = (await caption.boundingBox())!;
      expect(Math.round(box.height)).toBe(38);
      expect(Math.round(box.width)).toBeGreaterThanOrEqual(width < 600 ? 40 : 46);
    }
  }
});

test("테마 세그먼트는 data-theme·aria-pressed를 바꾸고 새로고침 후에도 유지한다", async ({page}) => {
  await ready(page);
  const group = page.getByRole("group", {name:"테마"});
  for (const [mode, label] of [["light", "라이트"], ["dark", "다크"]] as const) {
    await group.getByRole("button", {name:label, exact:true}).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
    await expect(group.locator(`[data-theme-option="${mode}"]`)).toHaveAttribute("aria-pressed", "true");
    await expect(group.locator('[aria-pressed="true"]')).toHaveCount(1);
  }
  await page.reload();
  await expect(runButton(page)).toBeEnabled();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator('[data-theme-option="dark"]')).toHaveAttribute("aria-pressed", "true");
  await setTheme(page, "system");
  await page.emulateMedia({colorScheme:"dark"});
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});

test("언어 메뉴는 키보드로 조작하고 Esc로 닫혀 트리거로 돌아간다", async ({page}) => {
  await ready(page);
  const trigger = page.getByRole("button", {name:"언어 KO", exact:true});
  await expect(trigger).toHaveAttribute("aria-haspopup", "menu");
  await trigger.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitemradio")).toHaveCount(4);
  await expect(menu.getByRole("menuitemradio", {name:"한국어"})).toBeFocused();
  await expect(menu.getByRole("menuitemradio", {name:"한국어"})).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitemradio", {name:"English"})).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(menu.getByRole("menuitemradio", {name:"简体中文"})).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.locator(".wb-title-space").click();
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("KO→EN→JA→ZH→KO 전환 시 문서·라벨·프리셋·비교 모달이 바뀌고 한글이 남지 않는다", async ({page}) => {
  test.setTimeout(120_000);
  const errors = collectErrors(page);
  await ready(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  const cycle = [...languages, languages[0]];
  for (let i = 1; i < cycle.length; i++) {
    const lang = cycle[i];
    await chooseLanguage(page, cycle[i - 1], lang);
    expect(await page.title()).toBe(lang.title);
    await expect(page.getByRole("tab", {name:lang.tab, exact:true})).toBeVisible();
    await expect(page.getByRole("button", {name:lang.run})).toBeVisible();
    await expect(page.locator(".wb-preset-main").first()).toContainText(lang.preset);
    await expect(page.locator(".wb-quick")).toHaveText(lang.preset);
    await page.getByRole("button", {name:lang.compare, exact:true}).click();
    const dialog = page.getByRole("dialog", {name:lang.compare});
    await expect(dialog.getByRole("slider").first()).toBeVisible();
    await expect(dialog.getByText(lang.before, {exact:true})).toBeVisible();
    await expect(dialog.getByText(lang.after, {exact:true})).toBeVisible();
    if (lang.id !== "ko") {
      const text = await textWithoutNames(page);
      expect(text.match(/.{0,30}[가-힣]+.{0,30}/)?.[0], lang.id + " (compare)").toBeUndefined();
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    if (lang.id !== "ko") {
      const text = await textWithoutNames(page);
      expect(text.match(/.{0,30}[가-힣]+.{0,30}/)?.[0], lang.id).toBeUndefined();
    }
    if (lang.id === "ja") {
      await page.reload();
      await expect(page.getByRole("button", {name:lang.run})).toBeEnabled();
      await expect(page.locator("html")).toHaveAttribute("lang", "ja");
      expect(await page.title()).toBe(lang.title);
      await expect(page.getByRole("button", {name:lang.trigger, exact:true})).toBeVisible();
    }
  }
  expect(errors).toEqual([]);
});

for (const [width, height] of [[1280, 800], [640, 400]]) {
  test(`${width}×${height} 접근성: 언어 메뉴와 비교 모달을 연 상태에서도 axe 위반 0`, async ({page}) => {
    test.setTimeout(120_000);
    await page.setViewportSize({width, height});
    await ready(page);
    for (const mode of ["light", "dark"]) {
      await setTheme(page, mode);
      await checkAccessibility(page);
      await page.getByRole("button", {name:"언어 KO", exact:true}).click();
      await expect(page.getByRole("menu")).toBeVisible();
      await fullyVisible(page.getByRole("menu"), width, height);
      await checkAccessibility(page);
      await page.keyboard.press("Escape");
      await compareButton(page).click();
      await expect(divider(compareDialog(page))).toBeVisible();
      await checkAccessibility(page);
      await page.keyboard.press("Escape");
      await expect(compareDialog(page)).toHaveCount(0);
    }
    await chooseLanguage(page, languages[0], languages[1]);
    await checkAccessibility(page);
  });
}

// ── Custom select lists ───────────────────────────────────────────────────────────────

/** The list lies inside the window, above everything else, and adds no page scrolling. */
async function checkListPlacement(page: Page, list: Locator) {
  const {width, height} = page.viewportSize()!;
  await fullyVisible(list, width, height);
  const covered = await list.evaluate(node => {
    const box = node.getBoundingClientRect();
    return [[box.left + 6, box.top + 6], [box.right - 6, box.top + 6], [box.left + 6, box.bottom - 6], [box.right - 6, box.bottom - 6]]
      .filter(([x, y]) => !node.contains(document.elementFromPoint(x, y))).length;
  });
  expect(covered, "corners hidden behind something").toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test("열린 선택 목록은 5팔레트 × 라이트·다크에서 axe 위반이 없다", async ({page}) => {
  test.setTimeout(180_000);
  const errors = collectErrors(page);
  await ready(page);
  for (const [id, name] of palettes) {
    await page.getByRole("button", {name, exact:true}).click();
    await expect(page.locator("html")).toHaveAttribute("data-palette", id);
    for (const mode of ["light", "dark"]) {
      await setTheme(page, mode);
      const list = await openSelect(quick(page));
      await expect(list.getByRole("option", {name:"웹·블로그 최적화"})).toHaveAttribute("aria-selected", "true");
      await list.getByRole("option", {name:"이메일·제출용"}).hover();
      await checkListPlacement(page, list);
      await checkAccessibility(page);
      if (id === "cobalt") await page.screenshot({path:`output/qa/select-open-${mode}.png`});
      await page.keyboard.press("Escape");
      await expect(list).toHaveCount(0);
    }
  }
  expect(errors).toEqual([]);
});

test("빠른 프리셋은 필 전체에 포커스 링 하나를 그리고 키보드로 고른다", async ({page}) => {
  await ready(page);
  const trigger = quick(page);
  await page.getByRole("button", {name:"폴더 추가"}).focus();
  await page.keyboard.press("Tab");
  await expect(trigger).toBeFocused();
  // The icon is inside the element that draws the ring, so nothing can cut through it.
  await expect(trigger.locator("svg")).toHaveCount(2);
  await expect(trigger).toHaveCSS("outline-style", "solid");
  await expect(trigger).toHaveCSS("border-radius", "6px");
  const active = () => page.evaluate(() => document.getElementById(document.activeElement!.getAttribute("aria-activedescendant") ?? "")?.textContent);
  await page.keyboard.press("ArrowDown");
  const list = openList(page);
  await expect(list).toBeVisible();
  expect(await active()).toBe("웹·블로그 최적화");
  await page.keyboard.press("End");
  expect(await active()).toBe("용량만 가볍게");
  await page.keyboard.press("Home");
  expect(await active()).toBe("직접 설정");
  await page.keyboard.press("s");
  expect(await active()).toBe("SNS 정방형");
  await page.keyboard.press("s");
  expect(await active()).toBe("SNS 세로형");
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("data-value", "P1");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Space");
  await expect(list).toHaveCount(0);
  await expect(trigger).toHaveAttribute("data-value", "P2");
  await page.keyboard.press("Enter");
  await expect(list).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(list).toHaveCount(0);
  await expect(trigger).not.toBeFocused();
  await openSelect(trigger);
  await page.locator(".wb-title-space").click();
  await expect(list).toHaveCount(0);
  await openSelect(trigger);
  await page.setViewportSize({width:1200, height:800});
  await expect(list).toHaveCount(0);
});

for (const [width, height] of [[1280, 800], [640, 400]]) {
  test(`${width}×${height}에서 모든 선택 목록이 잘리지 않고 비교 모달에서는 위로 열린다`, async ({page}) => {
    test.setTimeout(120_000);
    await page.setViewportSize({width, height});
    await ready(page);
    async function checkAll(scope: Locator, names: string[]) {
      await expect(scope.getByRole("combobox")).toHaveCount(names.length);
      for (const name of names) {
        const trigger = scope.getByRole("combobox", {name, exact:true});
        const list = await openSelect(trigger);
        await checkListPlacement(page, list);
        const selected = list.locator('[aria-selected="true"]');
        await expect(selected).toHaveCount(1);
        await expect(selected).toBeInViewport();
        await page.keyboard.press("Escape");
        await expect(list).toHaveCount(0);
        await expect(trigger).toBeFocused();
      }
    }
    await checkAll(page.locator(".wb-command"), ["프리셋 빠른 선택"]);
    const inspector = page.locator(".inspector");
    await inspector.getByText("고급 설정", {exact:true}).click();
    await checkAll(inspector, ["크기 기준", "필터", "출력 포맷", "메타데이터"]);
    await inspector.getByRole("tab", {name:"출력 규칙"}).click();
    await checkAll(inspector, ["이름 충돌"]);

    await compareButton(page).click();
    const compare = compareDialog(page);
    await expect(divider(compare)).toBeVisible();
    await checkAll(compare, ["출력 포맷", "압축 방식"]);
    const list = await openSelect(compare.getByRole("combobox", {name:"출력 포맷"}));
    await expect(list).toHaveAttribute("data-side", "top");
    await checkAccessibility(page);
    await page.screenshot({path:`output/qa/select-open-compare-${width}.png`});
    // Escape closes one layer at a time, and arrows must not change the photo behind the list.
    await page.keyboard.press("ArrowRight");
    await expect(compare.getByRole("button", {name:"이전 사진"})).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(compare).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(compare).toHaveCount(0);

    if (width < 1100) await page.getByRole("button", {name:"필터와 프리셋 열기"}).click();
    await page.getByRole("button", {name:"새 프리셋", exact:true}).click();
    const editor = page.getByRole("dialog", {name:"새 프리셋"});
    // The first press leaves the empty name, whose error moves every field below it. The list must still open, in place.
    const shortcut = editor.getByRole("combobox", {name:"단축키"});
    const shortcuts = await openSelect(shortcut);
    await expect(editor.getByRole("alert")).toBeVisible();
    const [field, box] = [(await shortcut.boundingBox())!, (await shortcuts.boundingBox())!];
    const gap = await shortcuts.getAttribute("data-side") === "top" ? field.y - box.y - box.height : box.y - field.y - field.height;
    expect(Math.abs(gap - 4)).toBeLessThan(1.5);
    await page.keyboard.press("Escape");
    await editor.getByText("고급 설정", {exact:true}).click();
    await checkAll(editor, ["단축키", "크기 기준", "필터", "출력 포맷", "메타데이터"]);
    await openSelect(editor.getByRole("combobox", {name:"단축키"}));
    await checkAccessibility(page);
    await page.screenshot({path:`output/qa/select-open-editor-${width}.png`});
    await page.keyboard.press("Escape");
    await expect(editor).toBeVisible();
  });
}

test("스캔 알림은 두 줄을 넘지 않고 3초 뒤 사라지며 포인터가 올라간 동안에는 남는다", async ({page}) => {
  test.setTimeout(90_000);
  await ready(page);
  const alert = page.getByRole("alert");
  const drop = async (count: number) => {
    const transfer = await page.evaluateHandle(count => {
      const files = new DataTransfer();
      for (let i = 0; i < count; i++) files.items.add(new File(["x"], `desktop-${i}.ini`, {type:"text/plain"}));
      return files;
    }, count);
    await page.dispatchEvent("body", "dragenter", {dataTransfer:transfer});
    await page.dispatchEvent("body", "drop", {dataTransfer:transfer});
    await expect(alert).toBeVisible();
    await transfer.dispose();
  };
  for (const [width, height] of [[1280, 800], [640, 400]]) {
    await page.setViewportSize({width, height});
    await page.mouse.move(width / 2, 5);
    await drop(19);
    await alert.hover();
    await expect(alert).toHaveText("0장 추가 · 미지원 19장");
    const lines = await alert.locator("span").evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size;
    });
    expect(lines).toBeLessThanOrEqual(2);
    expect((await alert.boundingBox())!.height).toBeLessThanOrEqual(56);
    await page.waitForTimeout(3500);
    await expect(alert).toBeVisible();
    await checkAccessibility(page);
    await page.screenshot({path:`output/qa/toast-${width}.png`});
    await page.mouse.move(width / 2, 5);
    await expect(alert).toHaveCount(0, {timeout:5000});
    await expect(page.locator(".app-notice")).toHaveCount(0);
  }
});

test("보고서용 스크린샷 4종을 저장한다", async ({page}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({width:1280, height:800});
  await ready(page);
  await setTheme(page, "light");
  await page.locator("#queue-row-sample-1").click();
  await page.mouse.move(0, 0);
  await page.screenshot({path:shots("ui-ko-light.png")});
  await chooseLanguage(page, languages[0], languages[1]);
  await setTheme(page, "dark");
  await page.mouse.move(0, 0);
  await page.screenshot({path:shots("ui-en-dark.png")});
  await chooseLanguage(page, languages[1], languages[2]);
  await setTheme(page, "light");
  await page.getByRole("button", {name:languages[2].trigger, exact:true}).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.screenshot({path:shots("ui-ja-light.png")});
  await page.keyboard.press("Escape");
  await chooseLanguage(page, languages[2], languages[0]);
  await compareButton(page).click();
  await expect(divider(compareDialog(page))).toBeVisible();
  await expect(compareDialog(page).locator("img").first()).toBeVisible();
  await page.waitForTimeout(600);
  await page.screenshot({path:shots("ui-compare-modal.png")});
});
