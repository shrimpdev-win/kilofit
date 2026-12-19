import { dimensions } from "./presets";
import { Scenes } from "./sampleScenes.js";
import type { Estimate, Format, ImageRef, QueueItem, Rules } from "./types";

export interface Sample {
  row: QueueItem;
  scene: string;
  seed: number;
  key: string;
  file?: File;
}

const catalog: [string, string, number, number, number, string, string][] = [
  ["IMG_4821.jpg","jpeg",4032,3024,5.6,"latte","카페후기"],
  ["IMG_4822.jpg","jpeg",3024,4032,4.9,"plant","카페후기"],
  ["브런치_플레이팅.jpg","jpeg",4000,3000,4.5,"brunch","카페후기"],
  ["제주_해안도로.jpg","jpeg",6000,4000,8.7,"coast","제주여행"],
  ["제주_노을_등대.jpg","jpeg",6000,4000,6.8,"sunset","제주여행"],
  ["한라산_능선.jpg","jpeg",4032,3024,2.4,"ridge","제주여행"],
  ["상품_세럼_대표.png","png",3000,3000,6.7,"serum","스토어상품"],
  ["상품_세럼_누끼.png","png",2400,2400,2.6,"serumAlpha","스토어상품"],
  ["상품_머그_01.jpg","jpeg",4000,4000,3.6,"mug","스토어상품"],
  ["상품_머그_상세컷.jpg","jpeg",2400,3600,3.1,"mugDetail","스토어상품"],
  ["상품_캔들_대표.jpg","jpeg",3600,3600,3.2,"candle","스토어상품"],
  ["대시보드_캡처.png","png",2880,1800,1.3,"dashboard","보고서"],
  ["모바일_주문내역.png","png",1170,2532,0.8,"mobile","보고서"],
  ["야경_원본.jpg","jpeg",3600,2400,9.9,"city","인쇄원고"],
  ["인물_프로필.jpg","jpeg",2400,3000,3.0,"portrait","인쇄원고"],
  ["로고_가로형.png","png",1600,640,0.2,"logo","보고서"],
  ["썸네일_데이지.webp","webp",800,600,0.14,"flower","카페후기"],
  ["스티커_고양이.png","png",480,480,0.96,"sticker","보고서"],
];

export const noOutput = {
  reason:null, outputBytes:null, outputWidth:null, outputHeight:null, outputFormat:null, outputName:null,
};

export function makeSamples(): Sample[] {
  return catalog.map(([displayName,format,width,height,mb,scene,relativeDir], index) => ({
    row:{id:"sample-" + (index + 1), displayName, format, width, height, bytes:Math.round(mb * 1_000_000),
      relativeDir, hasAlpha:["serumAlpha","sticker","logo"].includes(scene), hasExif:format === "jpeg", outcome:"queued",
      ...noOutput, thumb:null},
    scene, seed: (index + 3) * 97, key:relativeDir + "/" + displayName,
  }));
}

function holdCrop(row: QueueItem, rules: Rules) {
  const r = rules.resize;
  return rules.preventUpscale && r.kind === "crop" && (r.width > row.width || r.height > row.height);
}

function qualify(estimate: Estimate, row: QueueItem, rules: Rules, bytes: number): Estimate {
  estimate.estimatedBytes = bytes;
  if (rules.compression.kind === "target" && bytes > rules.compression.maxBytes) {
    estimate.predicted = "targetUnmet";
    estimate.note = "목표 용량 초과";
  } else if (rules.guardGrowth && bytes >= row.bytes) {
    const fits = row.format === estimate.outputFormat && row.width === estimate.width && row.height === estimate.height &&
      (!row.hasExif || rules.metadata === "keep") &&
      (!row.hasAlpha || estimate.outputFormat !== "jpeg");
    estimate.predicted = fits ? "keepOriginal" : "skipGrowth";
    estimate.note = fits ? "원본 유지" : "용량 증가 건너뜀";
    if (fits) estimate.estimatedBytes = row.bytes;
  }
  return estimate;
}

function baseEstimate(row: QueueItem, rules: Rules): Estimate {
  const outputFormat = rules.format === "source" ? row.format : rules.format;
  const quality = outputFormat !== "png" && rules.compression.kind === "quality" ? rules.compression.qualityByFormat?.[outputFormat as Format] ?? rules.compression.quality : null;
  return {id:row.id, ...dimensions(row.width,row.height,rules), outputFormat, qualityUsed:quality,
    estimatedBytes:null, predicted:"write", note:null};
}

function needsFormat(format: string, rules: Rules) {
  return !["jpeg", "png", "webp"].includes(format) || (format === "jpeg" && rules.compression.kind === "lossless");
}

export function estimateImage(row: QueueItem, rules: Rules): Estimate {
  const result = baseEstimate(row, rules);
  if (holdCrop(row,rules)) return {...result, predicted:"holdCrop", note:"확대 방지와 크롭 크기가 충돌합니다."};
  if (needsFormat(result.outputFormat, rules)) return {...result, predicted:"needFormat", note:"출력 형식을 선택하세요."};
  const area = result.width * result.height / (row.width * row.height);
  const scalar = result.outputFormat === "png" ? 1.5 : result.outputFormat === "webp" ? .52 : .74;
  const quality = result.qualityUsed ?? 78;
  const bytes = 140 + Math.round(row.bytes * area * scalar * (quality / 82));
  return qualify(result,row,rules,bytes);
}

export async function sourceCanvas(sample: Sample, edge: number) {
  const {row} = sample;
  let bitmap: ImageBitmap | undefined;
  try {
    if (sample.file) bitmap = await createImageBitmap(sample.file);
    return Scenes.paint({scene:sample.scene, seed:sample.seed, bitmap, w:row.width, h:row.height},edge);
  } finally {
    bitmap?.close();
  }
}

export async function thumbFor(sample: Sample) {
  if (typeof CanvasRenderingContext2D === "undefined") return null;
  const canvas = await sourceCanvas(sample, 100);
  return {url:canvas.toDataURL("image/png"), rev:0, width:canvas.width, height:canvas.height};
}

function transformed(source:HTMLCanvasElement, row:QueueItem, rules:Rules, result:Estimate, maxEdge:number) {
  const zoom = Math.min(1, maxEdge / Math.max(result.width,result.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1,Math.round(result.width * zoom));
  canvas.height = Math.max(1,Math.round(result.height * zoom));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw Error("이미지 캔버스를 열 수 없습니다.");
  ctx.imageSmoothingQuality = "high";
  if (result.outputFormat === "jpeg") {
    ctx.fillStyle = "rgb(" + rules.backgroundRgb.join(",") + ")";
    ctx.fillRect(0,0,canvas.width,canvas.height);
  }
  let ratio = rules.resize.kind === "crop" ? Math.max(canvas.width / row.width, canvas.height / row.height) :
    Math.min(canvas.width / row.width, canvas.height / row.height);
  if (rules.preventUpscale) ratio = Math.min(ratio, zoom);
  const width = row.width * ratio, height = row.height * ratio;
  ctx.drawImage(source, (canvas.width-width)/2, (canvas.height-height)/2, width,height);
  return canvas;
}

// VP8L literal stream with one prefix tree per channel. Canvas WebP export has no lossless switch.
function losslessWebp(canvas: HTMLCanvasElement): Blob {
  const { width, height } = canvas;
  if (width > 16384 || height > 16384) throw Error("invalidSize");
  const pixels = canvas.getContext("2d")!.getImageData(0, 0, width, height).data;
  const channels = [1, 0, 2, 3]; // VP8L stores green, red, blue, alpha.
  const varying = channels.filter(channel => {
    for (let i = channel + 4; i < pixels.length; i += 4) {
      if (pixels[i] !== pixels[channel]) return true;
    }
    return false;
  });
  const bytes = new Uint8Array(256 + varying.length * width * height);
  let bit = 0;
  function put(value: number, count: number) {
    const offset = bit >>> 3, shift = bit & 7;
    bytes[offset] |= value << shift;
    if (count + shift > 8) bytes[offset + 1] |= value >>> (8 - shift);
    if (count + shift > 16) bytes[offset + 2] |= value >>> (16 - shift);
    bit += count;
  }
  function singleSymbol(value: number) {
    put(1, 1); put(0, 1); put(1, 1); put(value, 8);
  }
  put(0x2f, 8);
  put(width - 1, 14); put(height - 1, 14);
  put(varying.includes(3) || pixels[3] !== 255 ? 1 : 0, 1);
  put(0, 6); // Version, transforms, color cache and meta-prefix flag.
  for (const channel of channels) {
    if (!varying.includes(channel)) {
      singleSymbol(pixels[channel]);
      continue;
    }
    // Code-length symbols 0 and 8 each have a one-bit code, in VP8L's prescribed order.
    put(0, 1); put(8, 4);
    for (const symbol of [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8]) put(symbol === 0 || symbol === 8 ? 1 : 0, 3);
    put(0, 1);
    for (let i = 0; i < 32; i++) put(255, 8); // 256 literals of length eight.
    if (channel === 1) for (let i = 0; i < 3; i++) put(0, 8); // No backward references.
  }
  singleSymbol(0); // Distance tree.
  const reversed = new Uint8Array(256);
  for (let i = 1; i < 256; i++) reversed[i] = (reversed[i >>> 1] >>> 1) | ((i & 1) << 7);
  for (let i = 0; i < pixels.length; i += 4) {
    for (const channel of varying) put(reversed[pixels[i + channel]], 8);
  }
  const size = Math.ceil(bit / 8), padded = size + (size % 2);
  const header = new Uint8Array(20);
  const view = new DataView(header.buffer);
  header.set([82, 73, 70, 70]); // RIFF
  view.setUint32(4, 12 + padded, true);
  header.set([87, 69, 66, 80, 86, 80, 56, 76], 8); // WEBP VP8L
  view.setUint32(16, size, true);
  return new Blob([header, bytes.subarray(0, padded)], { type: "image/webp" });
}

function encode(canvas: HTMLCanvasElement, format: string, quality: number | null) {
  if (format === "webp" && quality === null) return Promise.resolve(losslessWebp(canvas));
  return new Promise<Blob>((resolve,reject) => {
    const mime = "image/" + format;
    const done = (blob: Blob | null) => blob?.type === mime ? resolve(blob) : reject(Error("브라우저에서 이 형식을 인코딩할 수 없습니다."));
    if (quality === null) canvas.toBlob(done, mime);
    else canvas.toBlob(done, mime, quality / 100);
  });
}

export async function encodeImage(sample:Sample, rules:Rules, maxEdge = Infinity) {
  const {row} = sample;
  const estimate = baseEstimate(row,rules);
  if (holdCrop(row,rules) || needsFormat(estimate.outputFormat, rules)) {
    return {estimate:estimateImage(row,rules), blob:null};
  }
  if (estimate.width * estimate.height > 40_000_000 && !Number.isFinite(maxEdge)) throw Error("memoryLimit");
  const outputEdge = Math.max(estimate.width, estimate.height);
  const sourceEdge = Math.min(maxEdge, rules.compression.kind === "lossless" ? outputEdge : Math.min(1536, outputEdge));
  const source = await sourceCanvas(sample,sourceEdge);
  let blob: Blob;
  let quality = estimate.outputFormat === "png" || rules.compression.kind === "lossless" ? null : estimate.qualityUsed ?? 82;
  const mode = rules.compression;
  const allowShrink = mode.kind === "target" && mode.allowShrink && !["keep","pad","crop"].includes(rules.resize.kind);
  for (let stage = 0; ; stage++) {
    const canvas = transformed(source,row,rules,estimate,maxEdge);
    if (mode.kind === "target" && estimate.outputFormat !== "png") {
      quality = 40;
      blob = await encode(canvas,estimate.outputFormat,quality);
      if (blob.size <= mode.maxBytes) {
        let low = 41, high = 95;
        while (low <= high) {
          const mid = Math.floor((low + high)/2);
          const candidate = await encode(canvas,estimate.outputFormat,mid);
          if (candidate.size <= mode.maxBytes) { quality = mid; blob = candidate; low = mid+1; }
          else high = mid-1;
        }
      }
    } else {
      blob = await encode(canvas,estimate.outputFormat,quality);
    }
    if (!allowShrink || mode.kind !== "target" || blob.size <= mode.maxBytes || stage === 2) break;
    estimate.width = Math.max(1, Math.round(estimate.width * .85));
    estimate.height = Math.max(1, Math.round(estimate.height * .85));
  }
  estimate.qualityUsed = estimate.outputFormat === "png" ? null : quality;
  // A viewport-scaled encoding cannot decide whether the full output meets a byte limit.
  const full = Math.max(estimate.width,estimate.height) <= maxEdge;
  return {blob, estimate: full ? qualify(estimate,row,rules,blob.size) : estimateImage(row,rules)};
}

export async function imageRef(sample:Sample, edge:number, rev:number): Promise<ImageRef> {
  const canvas = await sourceCanvas(sample,edge);
  return {url:canvas.toDataURL("image/png"), width:canvas.width, height:canvas.height,rev};
}

export async function savedImageRef(url: string, width: number, height: number, edge: number, rev: number): Promise<ImageRef> {
  const scale = edge / Math.max(width, height);
  if (scale >= 1) return {url, width, height, rev};
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw Error("저장한 결과의 미리보기를 만들 수 없습니다.");
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return {url: canvas.toDataURL("image/png"), width: canvas.width, height: canvas.height, rev};
}
