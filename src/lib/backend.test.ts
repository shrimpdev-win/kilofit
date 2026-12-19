import {afterEach, describe, expect, it, vi} from "vitest";
import {createMockBackend} from "./mockBackend";
import {builtinPresets, dimensions, formatBytes, outputName, validatePattern, validatePreset} from "./presets";
import { Scenes } from "./sampleScenes.js";
import {encodeImage, estimateImage, makeSamples} from "./mockImages";
import type {Destination, Frame, QueueFilter, Rules} from "./types";

const rules = builtinPresets[0].rules;
const filter:QueueFilter={formats:[],states:[]};
const destination:Destination={folderId:null,folderPath:null,pattern:"{name}_compressed",preserveTree:false,collision:"number",replaceSource:false};

afterEach(()=>{localStorage.clear();vi.unstubAllGlobals();});

describe("preset and dimension contracts",()=>{
  it("uses decimal units and distinguishes padded dimensions from a fit",()=>{
    expect(formatBytes(500_000)).toBe("500 KB");
    expect(formatBytes(999)).toBe("999 B");
    expect(dimensions(300,200,{...rules,resize:{kind:"longEdge",pixels:1200}})).toEqual({width:300,height:200});
    expect(dimensions(300,200,{...rules,resize:{kind:"pad",width:1080,height:1350}})).toEqual({width:1080,height:1350});
    expect(dimensions(4000,3000,{...rules,resize:{kind:"fit",width:1000,height:900}})).toEqual({width:1000,height:750});
    expect(outputName("한글.원본.png",800,600,"jpeg","{index:03}_{name}_{width}x{height}",1)).toBe("001_한글.원본_800x600.jpg");
  });

  it("rejects invalid patterns, dimensions, quality, targets and conflicting shortcuts",()=>{
    const p=builtinPresets[0];
    for (const pattern of ["","../orig","aux","path/{name}","{other}","folder:name"])
      expect(validatePreset({...p,pattern},[p],p.id)).toBeTruthy();
    for(const compression of [{kind:"quality",quality:101},{kind:"target",maxBytes:0,allowShrink:false}] as const)
      expect(validatePreset({...p,rules:{...p.rules,compression}},[p],p.id)).toBeTruthy();
    expect(validatePreset({...p,name:"Copy"},[p])).toContain("단축키");
    expect(validatePreset({...p,rules:{...p.rules,resize:{kind:"width",pixels:0}}},[p],p.id)).toContain("크기");
    expect(validatePreset(p,builtinPresets,p.id)).toBeNull();
  });

  it("persists reordered drafts, deletes a built-in and restores all six without deleting user work",async()=>{
    const api=createMockBackend({empty:true,storage:localStorage});
    let list=await api.listPresets();
    list=await api.createPreset({...list.items[0],name:"상품 상세",shortcut:null},list.revision);
    const custom=list.items.at(-1)!;
    list=await api.updatePreset("P2",{...list.items[1],name:"수정된 기본값"},list.revision);
    expect(list.items[1].modified).toBe(true);
    list=await api.reorderPresets(list.items.map(p=>p.id).reverse(),list.revision);
    expect(list.items[0].id).toBe(custom.id);
    list=await api.deletePreset("P1",list.revision);
    expect(list.deletedBuiltinIds).toEqual(["P1"]);
    const second=createMockBackend({storage:localStorage});
    expect((await second.listPresets()).items).toHaveLength(6);
    await expect(second.restoreBuiltinPresets(0)).rejects.toThrow();
    list=await second.restoreBuiltinPresets(list.revision);
    expect(list.items.find(p=>p.id===custom.id)).toEqual(custom);
    expect(list.items.filter(p=>p.builtinId)).toHaveLength(6);
    expect(list.items.find(p=>p.id==="P2")).toEqual(builtinPresets[1]);
    expect(list.deletedBuiltinIds).toEqual([]);
  });

  it.each(["single", "all"])("restores a deleted built-in while preserving colliding user bindings (%s)", async mode => {
    const api = createMockBackend({storage: localStorage});
    let list = await api.listPresets();
    const factory = list.items[0];
    list = await api.deletePreset(factory.id, list.revision);
    list = await api.createPreset({...factory, shortcut: "alt+1", description: "사용자 설정"}, list.revision);
    const custom = list.items.at(-1)!;
    if (mode === "all") {
      for (const suffix of [" (Custom)", " (Custom 2)"]) {
        list = await api.createPreset({...factory, name: factory.name + suffix, shortcut: null}, list.revision);
      }
      list = await api.restoreBuiltinPresets(list.revision);
    } else {
      list = await api.resetBuiltinPreset(factory.id, list.revision);
    }
    expect(list.items.find(p => p.id === factory.id)).toEqual({...factory, shortcut: null});
    const expectedName = factory.name + (mode === "all" ? " (Custom 3)" : " (Custom)");
    expect(list.items.find(p => p.id === custom.id)).toEqual({...custom, name: expectedName});
    expect(list.deletedBuiltinIds).toEqual([]);
    expect(new Set(list.items.map(p => p.name)).size).toBe(list.items.length);
    expect(await createMockBackend({storage: localStorage}).listPresets()).toEqual(list);
  });

  it("reclaims factory shortcuts from other built-ins being reset in the same operation", async () => {
    const api = createMockBackend();
    let list = await api.listPresets();
    const [first, second] = list.items;
    list = await api.deletePreset(first.id, list.revision);
    list = await api.updatePreset(second.id, {...second, name: first.name, shortcut: first.shortcut}, list.revision);
    list = await api.restoreBuiltinPresets(list.revision);
    expect(list.items).toEqual(builtinPresets);
  });

  it("round-trips each palette and theme and detects stale revisions",async()=>{
    const api=createMockBackend({storage:localStorage});
    let settings=await api.loadSettings();
    for(const colorPalette of ["cobalt","terracotta","emerald","violet","obsidian"] as const)
      for(const themeMode of ["system","dark","light"] as const)
        settings=await api.saveSettings({...settings,colorPalette,themeMode},settings.revision);
    expect((await createMockBackend({storage:localStorage}).loadSettings()).revision).toBe(15);
    await expect(api.saveSettings(settings,0)).rejects.toThrow();
  });

  it("never copies a private original under a growth guard and enforces target before growth",()=>{
    const item={...makeSamples()[0].row,format:"png",hasExif:true};
    const settings:Rules={...rules,format:"source",resize:{kind:"keep"},compression:{kind:"lossless"}};
    expect(estimateImage(item,settings).predicted).toBe("skipGrowth");
    expect(estimateImage({...item,hasExif:false},settings).predicted).toBe("keepOriginal");
    expect(estimateImage(item,{...settings,compression:{kind:"target",maxBytes:1,allowShrink:false}}).predicted).toBe("targetUnmet");
    expect(estimateImage(item,{...settings,resize:{kind:"crop",width:9000,height:9000}}).predicted).toBe("holdCrop");
  });
});

describe("browser backend",()=>{
  it("returns filtered IDs, paginated counts, incremental estimates, and removes only requested files",async()=>{
    const api=createMockBackend();
    const {queueId}=await api.openQueue();
    const {ids,revision}=await api.listInputIds({queueId,query:"",filter});
    expect(ids.length).toBe(18);
    const page=await api.listInputs({queueId,query:"",filter:{states:["queued"],formats:["png"]},sort:{by:"name",dir:"asc"},offset:1,limit:2});
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBe("3");
    expect(page.counts.all).toBe(18);
    let finish!:(n:number)=>void;
    const done=new Promise<number>(resolve=>{finish=resolve;});
    const updates:number[]=[];
    await api.estimateItems({queueId,ids:ids.slice(0,4),rules,rev:9},frame=>{
      updates.push(frame.estimatedCount);
      if(frame.status==="completed")finish(frame.totalSelected);
    });
    expect(await done).toBe(4);
    expect(updates).toEqual([3,4]);
    const result=await api.removeInputs(queueId,ids.slice(0,1),revision);
    expect(result.removed).toBe(1);
    await expect(api.clearQueue(queueId,revision)).rejects.toThrow();
    expect((await api.clearQueue(queueId,result.revision)).removed).toBe(17);
  });

  it("reports actual mock blob bytes and retains successful rows when retrying the locked sample",async()=>{
    let serial = 0;
    const mockUrl=Object.assign(class {},{createObjectURL:()=> "blob:mock" + ++serial,revokeObjectURL:vi.fn()});
    vi.stubGlobal("URL",mockUrl);
    const api=createMockBackend({encode:async(sample,config)=>({
      blob:new Blob([new Uint8Array(500_000)],{type:"image/webp"}),estimate:estimateImage(sample.row,config)
    })});
    const {queueId}=await api.openQueue();
    const ids=["sample-1","sample-9"];
    const {revision}=await api.listInputIds({queueId,filter,query:""});
    const plan=await api.planBatch({queueId,ids,expectedRevision:revision,rules,destination});
    function terminal() {
      let resolve!:(frame:Frame)=>void;
      const promise=new Promise<Frame>(r=>{resolve=r;});
      return {promise,send:(frame:Frame)=>{if(frame.state==="completed") resolve(frame);}};
    }
    const first=terminal();
    const {jobId}=await api.startBatch({planId:plan.planId,requestId:"job-1",approvalId:null},first.send);
    expect((await first.promise).summary).toMatchObject({total:2,written:1,failed:1,outputBytes:500_000});
    const retry=terminal();
    await expect(api.retryFailed({jobId,ids,requestId:"mixed"},retry.send)).rejects.toMatchObject({code:"invalidSelection"});
    await api.retryFailed({jobId,ids:[ids[1]],requestId:"retry-1"},retry.send);
    expect((await retry.promise).summary).toMatchObject({total:2,written:2,failed:0,outputBytes:1_000_000});
    const replace=await api.planBatch({queueId,ids:[ids[0]],expectedRevision:revision,rules,destination:{...destination,collision:"overwrite"}});
    expect(replace.requiresOverwriteConfirm).toBe(true);
    await expect(api.startBatch({planId:replace.planId,requestId:"denied",approvalId:null},()=>{})).rejects.toThrow("확인");
    const removed = await api.removeInputs(queueId, [ids[0]], revision);
    expect(mockUrl.revokeObjectURL.mock.calls).toEqual([["blob:mock1"]]);
    await api.clearQueue(queueId, removed.revision);
    expect(mockUrl.revokeObjectURL.mock.calls).toEqual([["blob:mock1"], ["blob:mock2"]]);
  });
});

it("validates the expanded UTF-16 filename component like the native pattern validator", () => {
  for (const pattern of ["a..b", "photo.", "name ", "{index:0003}", "{index:0+2}", "😀".repeat(126) + "x", "x".repeat(253)]) {
    expect(validatePattern(pattern), pattern).toBeNull();
  }
  for (const pattern of [".", "..", "CONIN$.jpg", "conout$", "CLOCK$", "con .a", "COM¹", "LPT².a", "com³",
    "a\u007fb", "a\u009fb", "{{name}}", "{index:010}", "😀".repeat(127), "x".repeat(254), "{index}".repeat(37)]) {
    expect(validatePattern(pattern), pattern).toBeTruthy();
  }
});

it("advertises all native WebP compression modes", async () => {
  expect((await createMockBackend().getCapabilities()).modesByFormat.webp).toEqual(["lossless", "target", "quality"]);
});

it("reports an unavailable output format as failed and evicts jobs beyond the last 20", async () => {
  vi.useFakeTimers();
  try {
    const api = createMockBackend({ encode: async (sample, rules) => ({
      blob: null, estimate: { ...estimateImage(sample.row, rules), predicted: "needFormat" },
    }) });
    const { queueId } = await api.openQueue();
    const { revision } = await api.listInputIds({ queueId, filter, query: "" });
    let oldest = "";
    for (let n = 0; n < 21; n++) {
      const plan = await api.planBatch({ queueId, ids: ["sample-1"], expectedRevision: revision, rules, destination });
      const frames: Frame[] = [];
      const job = await api.startBatch({ planId: plan.planId, requestId: String(n), approvalId: null }, frame => frames.push(frame));
      if (!n) oldest = job.jobId;
      await vi.runAllTimersAsync();
      expect(frames.at(-1)?.summary.failed).toBe(1);
      expect(frames.flatMap(frame => frame.rows)).toContainEqual(expect.objectContaining({ outcome: "failed", reason: "needFormat" }));
    }
    await expect(api.retryFailed({ jobId: oldest, ids: [], requestId: "old" }, () => {})).rejects.toMatchObject({ code: "unknownJob" });
  } finally { vi.useRealTimers(); }
});

it("shares the lazy browser backend across concurrent calls and file imports", async () => {
  const { backend, importBrowserFiles } = await import("./backend");
  const [first, second] = await Promise.all([backend.openQueue(), backend.openQueue()]);
  expect(first.queueId).toBe(second.queueId);
  const scan = await importBrowserFiles(first.queueId, []);
  expect(scan.added).toBe(0);
  expect((await backend.getCapabilities()).features.presetCrud).toBe(true);
});

it("rejects lossless source JPEG in the estimate and the real browser encoder before creating a canvas", async () => {
  const sample = makeSamples()[0];
  const config: Rules = { ...rules, format: "source", compression: { kind: "lossless" }, guardGrowth: false };
  expect(estimateImage(sample.row, config)).toMatchObject({ predicted: "needFormat", qualityUsed: null });
  expect(await encodeImage(sample, config)).toMatchObject({ estimate: { predicted: "needFormat", qualityUsed: null }, blob: null });
});

it.each([
  { pattern: "same", warning: "outputConflict", written: 1, failed: 1 },
  { pattern: "a".repeat(252), warning: "invalidPattern", written: 0, failed: 2 },
])("checks the planned and final output paths for $warning", async ({ pattern, warning, written, failed }) => {
  vi.useFakeTimers();
  try {
    const revoke = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: () => "blob:first", revokeObjectURL: revoke });
    const api = createMockBackend({ encode: async (sample, config) => ({
      estimate: estimateImage(sample.row, config), blob: new Blob(["encoded"]),
    }) });
    const { queueId } = await api.openQueue();
    const { revision } = await api.listInputIds({ queueId, query: "", filter });
    const plan = await api.planBatch({ queueId, ids: ["sample-1", "sample-2"], expectedRevision: revision, rules,
      destination: { ...destination, pattern, collision: "overwrite" } });
    expect(plan.warnings.length).toBeGreaterThan(0);
    const frames: Frame[] = [];
    await api.startBatch({ planId: plan.planId, approvalId: null, requestId: "once" }, f => frames.push(f));
    await vi.runAllTimersAsync();
    expect(frames.at(-1)?.summary).toMatchObject({ written, failed });
    expect(frames.flatMap(f => f.rows)).toContainEqual(expect.objectContaining({ outcome: "failed", reason: warning }));
    expect(revoke).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("treats differently cased output names as one destination during overwrite", async () => {
  vi.useFakeTimers();
  try {
    const revoke = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: () => "blob:original", revokeObjectURL: revoke });
    vi.stubGlobal("createImageBitmap", async () => ({ width: 10, height: 10, close() {} }));
    const api = createMockBackend({ empty: true, encode: async (sample, config) => ({
      estimate: { ...estimateImage(sample.row, config), predicted: "write" }, blob: new Blob(["w"]),
    }) });
    const { queueId } = await api.openQueue();
    await api.importFiles(queueId, ["Photo.jpg", "photo.jpg"].map(name => new File(["data"], name, { type: "image/jpeg" })));
    const { ids, revision } = await api.listInputIds({ queueId, query: "", filter });
    const plan = await api.planBatch({ queueId, ids, expectedRevision: revision, rules, destination: { ...destination, collision: "overwrite" } });
    expect(plan.warnings).toHaveLength(1);
    const frames: Frame[] = [];
    await api.startBatch({ planId: plan.planId, approvalId: null, requestId: "case" }, f => frames.push(f));
    await vi.runAllTimersAsync();
    expect(frames.at(-1)?.summary).toMatchObject({ written: 1, failed: 1 });
    expect(frames.flatMap(f => f.rows)).toContainEqual(expect.objectContaining({ id: ids[1], reason: "outputConflict" }));
    expect(revoke).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("encodes full-resolution lossless WebP as VP8L and passes no quality to PNG export", async () => {
  const sample = makeSamples()[0];
  Object.assign(sample.row, { width: 1600, height: 1, bytes: 50000 });
  const source = document.createElement("canvas");
  const paint = vi.spyOn(Scenes, "paint").mockReturnValue(source);
  const context = { drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray(1600 * 4).fill(100) }) };
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const toBlob = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback, mime) => callback(new Blob(["png"], { type: mime })));
  try {
    const config: Rules = { ...rules, format: "webp", resize: { kind: "keep" }, compression: { kind: "lossless" }, guardGrowth: false };
    const webp = await encodeImage(sample, config);
    expect(webp.estimate.qualityUsed).toBeNull();
    expect(paint).toHaveBeenCalledWith(expect.anything(), 1600);
    expect(toBlob).not.toHaveBeenCalled();
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = reject;
      reader.readAsArrayBuffer(webp.blob!);
    });
    expect(new TextDecoder().decode(bytes.slice(12, 16))).toBe("VP8L");
    const png = await encodeImage(sample, { ...config, format: "png" });
    expect(png.estimate.qualityUsed).toBeNull();
    expect(toBlob.mock.calls).toEqual([[expect.any(Function), "image/png"]]);
  } finally { paint.mockRestore(); getContext.mockRestore(); toBlob.mockRestore(); }
});
