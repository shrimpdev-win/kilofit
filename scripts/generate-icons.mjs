// Renders every icon and installer bitmap from src-tauri/icons/app-icon.svg.
//   node scripts/generate-icons.mjs            write the assets
//   node scripts/generate-icons.mjs --preview  also write a contact sheet to output/icons/
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const at = (...parts) => path.join(root, ...parts);
const source = fs.readFileSync(at("src-tauri/icons/app-icon.svg"), "utf8");

// 32 px comes first: Tauri uses the first ICO entry as the window icon.
const ICO_SIZES = [32, 16, 24, 48, 64, 128, 256];
const PNG_TARGETS = [
  ["src-tauri/icons/32x32.png", 32],
  ["src-tauri/icons/128x128.png", 128],
  ["src-tauri/icons/128x128@2x.png", 256],
  ["src/components/window-icon.png", 96],
];

function dib(size, rgba) {
  const maskStride = Math.ceil(size / 32) * 4;
  const buf = Buffer.alloc(40 + size * size * 4 + maskStride * size);
  buf.writeUInt32LE(40, 0);
  buf.writeInt32LE(size, 4);
  buf.writeInt32LE(size * 2, 8); // colour rows plus the AND mask
  buf.writeUInt16LE(1, 12);
  buf.writeUInt16LE(32, 14);
  buf.writeUInt32LE(size * size * 4 + maskStride * size, 20);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const from = ((size - 1 - y) * size + x) * 4;
      const to = 40 + (y * size + x) * 4;
      buf[to] = rgba[from + 2];
      buf[to + 1] = rgba[from + 1];
      buf[to + 2] = rgba[from];
      buf[to + 3] = rgba[from + 3];
      if (rgba[from + 3] === 0) buf[40 + size * size * 4 + y * maskStride + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return buf;
}

function ico(frames) {
  const head = Buffer.alloc(6 + frames.length * 16);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(frames.length, 4);
  let offset = head.length;
  frames.forEach(({ size, data }, i) => {
    const at = 6 + i * 16;
    head[at] = size % 256;
    head[at + 1] = size % 256;
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(data.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...frames.map(frame => frame.data)]);
}

function bmp24(width, height, rgba) {
  const stride = Math.ceil((width * 3) / 4) * 4;
  const buf = Buffer.alloc(54 + stride * height);
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(stride * height, 34);
  buf.writeInt32LE(2835, 38);
  buf.writeInt32LE(2835, 42);
  for (let y = 0; y < height; y++) {
    let to = 54 + y * stride;
    for (let x = 0; x < width; x++) {
      const from = ((height - 1 - y) * width + x) * 4;
      buf[to++] = rgba[from + 2];
      buf[to++] = rgba[from + 1];
      buf[to++] = rgba[from];
    }
  }
  return buf;
}

const bars = (a, b, h) => `<div style="display:flex;gap:${h}px;margin-top:${h + 1}px">
  <i style="width:${a}px;height:${h}px;border-radius:9px;background:#2563EB"></i>
  <i style="width:${b}px;height:${h}px;border-radius:9px;background:#38BDF8"></i>
  <i style="width:${b}px;height:${h}px;border-radius:9px;background:#34D399"></i></div>`;
const wordmark = `<div style="display:flex;flex-direction:column;align-items:flex-end">
  <b style="font-size:14px;letter-spacing:-.4px;line-height:1.1">KiloFit</b>${bars(18, 9, 3)}</div>`;
const icon = size => `<img src="ICON" width="${size}" height="${size}" style="display:block">`;

const sidebar = height => `<div style="width:164px;height:${height}px;padding:24px 16px 22px;display:flex;flex-direction:column;
    align-items:center;justify-content:space-between;background:linear-gradient(180deg,#F4F8FF,#E9F1FF 58%,#E2ECFE);border-right:1px solid #D8E4F8">
  <div style="width:100%"><b style="display:block;font-size:21px;letter-spacing:-.6px;line-height:1.1">KiloFit</b>${bars(28, 14, 4)}</div>
  ${icon(96)}
  <div style="width:100%;padding:10px;background:#FFF;border:1px solid #D6E3F8;border-radius:10px;font-size:10px;font-weight:600;color:#475569">
    <div style="display:flex;justify-content:space-between"><span>4032×3024</span><span>5.6 MB</span></div>
    <div style="margin:8px 0;height:5px;border-radius:9px;background:#E2E8F0"><div style="width:18%;height:100%;border-radius:9px;background:linear-gradient(90deg,#2563EB,#34D399)"></div></div>
    <div style="display:flex;justify-content:space-between;color:#0F172A;font-weight:700"><span>1200×900</span><span style="color:#047857">248 KB</span></div>
  </div></div>`;
const strip = (width, height, size, border) => `<div style="width:${width}px;height:${height}px;display:flex;align-items:center;
    justify-content:flex-end;gap:10px;padding:0 12px;background:#FFF;border-bottom:${border}">${wordmark}${icon(size)}</div>`;

const BITMAPS = [
  { name: "installer-sidebar", css: [164, 314], out: [328, 628], html: sidebar(314) },
  { name: "installer-header", css: [150, 57], out: [300, 114], html: strip(150, 57, 38, "0") },
  { name: "wix-dialog", css: [493, 312], out: [493, 312], html: sidebar(312) },
  { name: "wix-banner", css: [493, 58], out: [493, 58], html: strip(493, 58, 40, "1px solid #DCE4F0") },
];

const browser = await chromium.launch({ args: ["--disable-lcd-text", "--font-render-hinting=none"] });
try {
  const page = await browser.newPage();

  // Rasterise at 8x and halve down, which keeps 16-32 px edges cleaner than a direct draw.
  const render = async size => {
    const { png, rgba } = await page.evaluate(async ({ svg, size }) => {
      const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
      for (const node of doc.querySelectorAll("[data-min],[data-max]")) {
        const { min = 0, max = Infinity } = node.dataset;
        if (size < Number(min) || size > Number(max)) node.remove();
        else node.removeAttribute("display");
      }
      let scale = size <= 256 ? 8 : 1;
      const root = doc.documentElement;
      root.setAttribute("width", size * scale);
      root.setAttribute("height", size * scale);
      const image = new Image();
      image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(doc));
      await image.decode();
      let from = image;
      let canvas;
      for (;; scale /= 2) {
        canvas = new OffscreenCanvas(size * scale, size * scale);
        const context = canvas.getContext("2d");
        context.imageSmoothingQuality = "high";
        context.drawImage(from, 0, 0, size * scale, size * scale);
        from = canvas;
        if (scale === 1) break;
      }
      const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
      return { png: Array.from(bytes), rgba: Array.from(canvas.getContext("2d").getImageData(0, 0, size, size).data) };
    }, { svg: source, size });
    return { png: Buffer.from(png), rgba };
  };

  const write = (file, data) => {
    fs.writeFileSync(at(file), data);
    console.log(`${file} (${data.length} bytes)`);
  };

  for (const [file, size] of PNG_TARGETS) write(file, (await render(size)).png);
  const frames = [];
  const sheet = [];
  for (const size of ICO_SIZES) {
    const { png, rgba } = await render(size);
    frames.push({ size, data: size === 256 ? png : dib(size, rgba) });
    sheet.push({ size, url: "data:image/png;base64," + png.toString("base64") });
  }
  write("src-tauri/icons/icon.ico", ico(frames));

  const iconUrl = "data:image/png;base64," + (await render(512)).png.toString("base64");
  for (const { name, css, out, html } of BITMAPS) {
    const view = await browser.newPage({ viewport: { width: css[0], height: css[1] }, deviceScaleFactor: 2 });
    await view.setContent(`<!doctype html><style>*{box-sizing:border-box}body{margin:0;overflow:hidden;background:#FFF;color:#0F172A;
      font-family:'Segoe UI Variable Display','Segoe UI',sans-serif}</style>${html.replaceAll("ICON", iconUrl)}`);
    const shot = (await view.screenshot()).toString("base64");
    const rgba = await view.evaluate(async ({ shot, out }) => {
      const image = new Image();
      image.src = "data:image/png;base64," + shot;
      await image.decode();
      const context = new OffscreenCanvas(...out).getContext("2d");
      context.imageSmoothingQuality = "high";
      context.drawImage(image, 0, 0, ...out);
      return Array.from(context.getImageData(0, 0, ...out).data);
    }, { shot, out });
    await view.close();
    write(`src-tauri/windows/${name}.bmp`, bmp24(...out, rgba));
  }

  if (process.argv.includes("--preview")) {
    const row = bg => `<div style="display:flex;gap:20px;align-items:center;padding:20px;background:${bg}">${sheet.map(({ size, url }) =>
      `<img src="${url}" width="${size}">${size < 48 ? `<img src="${url}" width="${size * 4}" style="image-rendering:pixelated">` : ""}`).join("")}</div>`;
    await page.setViewportSize({ width: 1180, height: 600 });
    await page.setContent(`<body style="margin:0">${row("#F3F3F3")}${row("#1F1F1F")}`);
    fs.mkdirSync(at("output/icons"), { recursive: true });
    await page.screenshot({ path: at("output/icons/icon-sheet.png") });
  }
} finally {
  await browser.close();
}
