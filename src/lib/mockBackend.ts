import type {
  ApiError, Backend, BatchPlan, Capabilities, Estimate, EstimateFrame, Frame, JobState, OutputFolderRef,
  PreviewResult, QueueCounts, QueueFilter, QueueItem, QueueSort, Row, ScanReport, Summary,
} from "./types";
import { createStorage, requireRevision } from "./mockStorage";
import { encodeImage, estimateImage, imageRef, makeSamples, noOutput, savedImageRef, thumbFor, type Sample } from "./mockImages";
import { outputName, validatePattern } from "./presets";
import { createTranslator, isLocale } from "./i18n";

/** Errors carry native error codes so the UI can show them in the current language. */
const fail = (code: string, message: string) => Object.assign(Error(message), {code, retryable: false, itemId: null});
/** The download dialog is built outside React; it follows the document language set by the app. */
const documentT = () => {
  const lang = typeof document === "undefined" ? undefined : document.documentElement.lang;
  return createTranslator(isLocale(lang) ? lang : "ko");
};

type PlanArgs = Parameters<Backend["planBatch"]>[0];
type Plan = PlanArgs & BatchPlan & { invalidNames: Set<string> };
type Job = {
  id: string; plan:Plan; pending:string[]; results:Map<string,Row>; seq:number;
  writtenPaths:Set<string>; state:JobState; started:number; send:(f:Frame)=>void; retry:boolean;
};

const capabilities:Capabilities = {
  readFormats:["jpeg","png","webp"], writeFormats:["jpeg","png","webp"],
  modesByFormat:{jpeg:["quality","target"],png:["lossless","target"],webp:["lossless","target","quality"]},
  metadataByFormat:{jpeg:["strip","copyright","keep"],png:["strip","copyright","keep"],webp:["strip","copyright","keep"]},
  features:{lossyWebp:true,avifOutput:false,fitCompare:true,pixelCompare:false,presetCrud:true,storageReadOnly:false},
};
const emptyReport = ():ScanReport => ({duplicates:0,unsupported:[],denied:[]});
const delay = (ms:number) => new Promise<void>(resolve => setTimeout(resolve,ms));
const uid = () => crypto.randomUUID();
const sampleFolder = "browser-memory/output";
const writeMethods = ["createPreset","updatePreset","deletePreset","reorderPresets","resetBuiltinPreset","restoreBuiltinPresets","saveSettings"] as const;
export const readOnlyError = () => Object.assign(Error("더 최신 버전에서 저장한 파일을 보호하기 위해 읽기 전용으로 열었습니다."),
  {code:"readOnlyStorage",retryable:false,itemId:null});

/** Mirrors the native read-only storage: reads succeed, every write fails with `readOnlyStorage`. */
function readOnlyStorage(methods:ReturnType<typeof createStorage>) {
  for (const name of writeMethods) Object.assign(methods,{[name]:async()=>{throw readOnlyError();}});
  return methods;
}

const pathKey = (path: string) => path.replaceAll("\\", "/").toLowerCase();
const outputPrefix = (folder: string, preserveTree: boolean, item: QueueItem) =>
  folder + "/" + (preserveTree && item.relativeDir ? item.relativeDir + "/" : "");

function summarize(job:Job):Summary {
  const summary:Summary = {total:job.plan.ids.length, written:0, keptOriginal:0, skipped:0, failed:0,
    canceled:0,inputBytesWithOutput:0,outputBytes:0,elapsedMs:Math.max(1,Date.now()-job.started),itemsPerSecond:0};
  for (const row of job.results.values()) {
    if (row.outcome !== "queued" && row.outcome !== "working") summary[row.outcome]++;
    if (row.outputBytes !== null) {
      summary.inputBytesWithOutput += row.inputBytes;
      summary.outputBytes += row.outputBytes;
    }
  }
  summary.itemsPerSecond = (summary.written + summary.keptOriginal + summary.skipped + summary.failed) * 1000 / summary.elapsedMs;
  return summary;
}

function rowOf(item:QueueItem):Row {
  return {id:item.id,outcome:item.outcome,reason:item.reason,inputBytes:item.bytes,outputBytes:item.outputBytes,
    outputId:null,outputPath:null,outputName:item.outputName,width:item.outputWidth,height:item.outputHeight,minTriedBytes:null};
}

export function createMockBackend(options:{empty?:boolean; storage?:Storage; encode?:typeof encodeImage;
  /** Item ids whose batch estimate fails with `memoryLimit` (test flag). */ estimateFailures?:string[]; readOnly?:boolean} = {}) {
  const qid = uid();
  const samples = new Map<string,Sample>();
  for (const sample of options.empty ? [] : makeSamples()) samples.set(sample.row.id,sample);
  const plans = new Map<string,Plan>(), jobs = new Map<string,Job>(), requests = new Map<string,string>();
  const approvals = new Map<string,string>(), estimating = new Set<string>();
  const exports = new Map<string, {id:string; url:string; name:string}>();
  const saved = new Map<string,{rules:string; url:string; estimate:Estimate}>();
  const thumbs = new Map<string,Promise<QueueItem["thumb"]>>();
  let revision = 1, report = emptyReport(), previewUrl:string|null = null, previewGeneration=0;
  const encoder = options.encode ?? encodeImage;
  const failEstimate = new Set(options.estimateFailures ?? []);
  const memoryError = (itemId: string): ApiError => ({
    code: "memoryLimit", message: "이미지 처리에 필요한 메모리가 한도를 초과합니다.", retryable: false, itemId,
  });
  const get = (id:string) => {
    const sample = samples.get(id);
    if (!sample) throw fail("notFound", "항목을 찾을 수 없습니다.");
    return sample;
  };
  function match(query:string, filter:QueueFilter) {
    const term = query.trim().toLocaleLowerCase();
    return [...samples.values()].map(s=>s.row).filter(row =>
      (!term || (row.relativeDir + "/" + row.displayName).toLocaleLowerCase().includes(term)) &&
      (!filter.formats.length || filter.formats.includes(row.format)) &&
      (!filter.states.length || filter.states.includes(row.outcome)));
  }
  function counts():QueueCounts {
    const count:QueueCounts = {all:samples.size,wait:0,done:0,warn:0,fail:0,byFormat:{}};
    for (const {row} of samples.values()) {
      count.byFormat[row.format] = (count.byFormat[row.format] ?? 0) + 1;
      switch (row.outcome) {
        case "queued": case "working": count.wait++; break;
        case "written": case "keptOriginal": count.done++; break;
        case "failed": count.fail++; break;
        default: count.warn++;
      }
    }
    return count;
  }
  function sort(items:QueueItem[], spec:QueueSort) {
    if (spec.by === "order") return spec.dir === "asc" ? items : items.reverse();
    return items.sort((a,b) => {
      let diff=0;
      switch(spec.by) {
        case "name": diff=a.displayName.localeCompare(b.displayName,"ko",{numeric:true}); break;
        case "pixels": diff=a.width*a.height-b.width*b.height; break;
        case "bytes": diff=a.bytes-b.bytes; break;
        case "status": diff=a.outcome.localeCompare(b.outcome); break;
      }
      return spec.dir === "asc" ? diff : -diff;
    });
  }
  function emit(job:Job,rows:Row[]) {
    job.send({...job.state,v:1,seq:++job.seq,jobId:job.id,summary:summarize(job),rows,needsRefresh:false});
  }
  function record(job:Job, sample:Sample, row:Row) {
    job.results.set(row.id,row);
    Object.assign(sample.row,{outcome:row.outcome,reason:row.reason,outputBytes:row.outputBytes,
      outputWidth:row.width,outputHeight:row.height,outputName:row.outputName,
      outputFormat:row.outputBytes === null ? null : (job.plan.rules.format === "source" ? sample.row.format : job.plan.rules.format)});
  }
  function canceled(job:Job) { return job.state.state === "canceling"; }
  function running() {return [...jobs.values()].some(j=>!["completed","canceled"].includes(j.state.state));}
  function requireIdle() {if (running()) throw fail("jobBusy", "현재 작업을 마친 뒤 시도하세요.");}
  function remove(ids:string[], expected:number) {
    requireIdle();
    requireRevision(revision,expected);
    let removed=0;
    const selected = new Set(ids);
    for (const [path, file] of exports) {
      if (!selected.has(file.id)) continue;
      if (file.url.startsWith("blob:")) URL.revokeObjectURL(file.url);
      exports.delete(path);
    }
    for(const id of selected) {
      if (samples.delete(id)) removed++;
      thumbs.delete(id);
      saved.delete(id);
    }
    if (removed) revision++;
    return {revision,removed};
  }
  function addReport(part:ScanReport,added:number) {
    report = {duplicates:report.duplicates+part.duplicates,unsupported:[...report.unsupported,...part.unsupported],denied:[...report.denied,...part.denied]};
    if(added) revision++;
    return {scanId:uid(),added,report:part};
  }
  async function importFiles(_queueId:string, files:File[]) {
    requireIdle();
    const part = emptyReport();
    let added=0;
    for(const file of files) {
      const path = file.webkitRelativePath || file.name;
      const key = path + ":" + file.size + ":" + file.lastModified;
      if ([...samples.values()].some(s=>s.key===key)) {part.duplicates++; continue;}
      const format = file.type.split("/")[1] || path.split(".").pop()?.toLowerCase()?.replace(/^jpg$/,"jpeg");
      if(!format || !capabilities.readFormats.includes(format)) {part.unsupported.push({displayName:path,code:"unsupportedFormat"}); continue;}
      try {
        const bmp = await createImageBitmap(file);
        const width=bmp.width, height=bmp.height;
        bmp.close();
        const row:QueueItem = {id:uid(),displayName:file.name,relativeDir:path.includes("/") ? path.slice(0,path.lastIndexOf("/")) : "",
          format,width,height,bytes:file.size,hasAlpha:format!=="jpeg",hasExif:true,outcome:"queued", ...noOutput,thumb:null};
        samples.set(row.id,{row,file,key,scene:"",seed:0});
        added++;
      } catch {part.denied.push({displayName:path,code:"decodeFailed"});}
    }
    return addReport(part,added);
  }
  async function runItem(job:Job, sample:Sample):Promise<Row> {
    const item = sample.row;
    const result:Row = {...rowOf(item),outcome:"failed",reason:null,outputBytes:null,outputName:null,width:null,height:null};
    if (job.plan.invalidNames.has(item.id)) return {...result,reason:"invalidPattern"};
    if (item.id === "sample-9" && !job.retry) {
      const prediction = estimateImage(item, job.plan.rules).predicted;
      return {...result,reason:prediction === "needFormat" ? "needFormat" : "fileLocked"};
    }
    const {estimate,blob} = await encoder(sample,job.plan.rules);
    if (estimate.predicted === "targetUnmet") return {...result,reason:"targetUnmet",minTriedBytes:estimate.estimatedBytes};
    if (estimate.predicted === "needFormat") return {...result,reason:"needFormat"};
    if (estimate.predicted === "holdCrop" || estimate.predicted === "skipGrowth") {
      return {...result,outcome:"skipped",reason:estimate.predicted === "skipGrowth" ? "noSavings" : estimate.predicted};
    }
    if (!blob) return {...result,reason:"encodeFailed"};
    const keep = estimate.predicted === "keepOriginal";
    const dest = job.plan.destination;
    let name = outputName(item.displayName,estimate.width,estimate.height,estimate.outputFormat,dest.pattern,job.plan.ids.indexOf(item.id)+1);
    const base = outputPrefix(job.plan.outputFolderDisplay, dest.preserveTree, item);
    let path = base + name;
    if ((dest.replaceSource || dest.collision === "overwrite") && job.writtenPaths.has(pathKey(path))) {
      return {...result, reason:"outputConflict"};
    }
    if (exports.has(pathKey(path))) {
      if (dest.collision === "skip") return {...result,outcome:"skipped",reason:"collision"};
      if (dest.collision === "number") {
        let i=2;
        const original = name;
        do {name = original.replace(/(\.[^.]+)$/, "_" + i++ + "$1"); path=base+name;} while (exports.has(pathKey(path)));
      }
    }
    if (name.length > 255) return {...result, reason:"invalidPattern"};
    if (canceled(job)) return {...result,outcome:"canceled"};
    let url:string;
    if (keep && !sample.file) url = (await imageRef(sample,768,0)).url;
    else url = URL.createObjectURL(keep && sample.file ? sample.file : blob);
    if (canceled(job)) { if (url.startsWith("blob:")) URL.revokeObjectURL(url); return {...result,outcome:"canceled"}; }
    const key = pathKey(path);
    const previous = exports.get(key);
    if(previous?.url.startsWith("blob:")) URL.revokeObjectURL(previous.url);
    exports.set(key,{id:item.id,url,name});
    job.writtenPaths.add(key);
    saved.set(item.id,{rules:JSON.stringify(job.plan.rules),url,estimate});
    return {...result, outcome:keep ? "keptOriginal":"written",outputId:uid(),outputName:name,outputPath:path,
      width:estimate.width,height:estimate.height,outputBytes:keep ? item.bytes : blob.size};
  }
  async function pump(job:Job) {
    while(job.pending.length) {
      await delay(65);
      if(job.state.state === "paused") continue;
      if(canceled(job)) break;
      const id = job.pending.shift()!;
      const sample = get(id);
      sample.row.outcome="working";
      emit(job,[rowOf(sample.row)]);
      let row:Row;
      try {row = await runItem(job,sample);}
      catch(error) {row = {...rowOf(sample.row),outcome:"failed",reason:error instanceof Error ? error.message : "encodeFailed",outputBytes:null};}
      record(job,sample,row);
      emit(job,[row]);
      if(job.state.state === "pausing") { job.state={state:"paused",reason:null}; emit(job,[]); }
    }
    const remaining:Row[]=[];
    for(const id of job.pending) {
      const sample=get(id),row:Row={...rowOf(sample.row),outcome:"canceled",reason:null,outputBytes:null};
      record(job,sample,row);
      remaining.push(row);
    }
    job.pending=[];
    job.state={state:canceled(job) ? "canceled":"completed",reason:null};
    emit(job,remaining);
  }

  const backend:Backend = {
    ...(options.readOnly ? readOnlyStorage(createStorage(options.storage)) : createStorage(options.storage)),
    getCapabilities:async()=>{
      const caps=structuredClone(capabilities);
      caps.features.storageReadOnly=!!options.readOnly;
      return caps;
    },
    openQueue:async()=>({queueId:qid}),
    async pickInputs(queueId,kind,recursive) {
      const input = document.createElement("input");
      input.type="file"; input.multiple=true; input.accept="image/jpeg,image/png,image/webp";
      if(kind === "folder") input.webkitdirectory=true;
      const files = await new Promise<File[]>((resolve)=>{
        input.onchange=()=>resolve(Array.from(input.files ?? []));
        input.oncancel=()=>resolve([]);
        input.click();
      });
      return files.length ? importFiles(queueId,files.filter(f=>recursive || !f.webkitRelativePath.split("/")[2])) : null;
    },
    async importPaths(_queueId,paths) {
      const part=emptyReport();
      for(const path of paths) part.denied.push({displayName:path,code:"browserFileRequired"});
      return addReport(part,0);
    },
    async listInputs({query,filter,sort:spec,offset,limit}) {
      const all = sort(match(query,filter),spec);
      const page=all.slice(offset,offset+limit);
      for(const item of page) {
        if(!thumbs.has(item.id)) thumbs.set(item.id,thumbFor(get(item.id)).catch(()=>null));
        item.thumb=await thumbs.get(item.id)!;
      }
      return {queueId:qid,revision,totalCount:samples.size,matchedCount:all.length,counts:counts(),items:structuredClone(page),
        nextCursor:offset+limit<all.length ? String(offset+limit):null,activeScanIds:[],report:structuredClone(report),defaultOutputPath:sampleFolder};
    },
    listInputIds:async({query,filter})=>({ids:match(query,filter).map(i=>i.id),revision}),
    clearQueue:async(_queueId,expected)=>remove([...samples.keys()],expected),
    removeInputs:async(_queueId,ids,expected)=>remove(ids,expected),
    pickOutput:async():Promise<OutputFolderRef>=>({folderId:"demo-output",displayPath:sampleFolder}),
    async planBatch(args) {
      requireIdle(); requireRevision(revision,args.expectedRevision);
      if(!args.ids.length || new Set(args.ids).size!==args.ids.length) throw fail("noTargets", "실행할 항목을 선택하세요.");
      const error = validatePattern(args.destination.pattern);
      if(error) throw fail("invalidPattern", error);
      const folder=args.destination.folderPath ?? sampleFolder;
      const names: string[] = [], warnings: string[] = [], conflicts: string[] = [];
      const planned = new Set<string>(), invalidNames = new Set<string>();
      const t = documentT();
      for (const [i, id] of args.ids.entries()) {
        const item = get(id).row, estimate = estimateImage(item, args.rules);
        const name = outputName(item.displayName, estimate.width, estimate.height, estimate.outputFormat, args.destination.pattern, i + 1);
        if (name.length > 255) {
          invalidNames.add(id);
          warnings.push(item.displayName + " · " + t("editor.errPattern"));
          continue;
        }
        names.push(name);
        const path = outputPrefix(folder, args.destination.preserveTree, item) + name;
        const key = pathKey(path);
        if (planned.has(key)) warnings.push(path + " · " + t("errors.outputConflict"));
        else if (exports.has(key)) conflicts.push(path);
        planned.add(key);
      }
      const view: BatchPlan = {
        planId:uid(), targetCount:args.ids.length, outputFolderDisplay:folder, conflicts, warnings, examples:names.slice(0,3),
        requiresReplaceApproval:args.destination.replaceSource,
        requiresOverwriteConfirm:args.destination.collision === "overwrite" && conflicts.length > 0,
      };
      plans.set(view.planId, { ...structuredClone(args), ...view, invalidNames });
      return view;
    },
    async confirmReplace(planId) {
      if(!plans.has(planId)) throw fail("unknownPlan", "작업 계획을 찾을 수 없습니다.");
      const approvalId=uid(); approvals.set(planId,approvalId);
      return {approvalId};
    },
    async estimateItem(_queueId,id,rules,rev) {
      if (failEstimate.has(id)) throw memoryError(id);
      return {rev,row:estimateImage(get(id).row,rules)};
    },
    async estimateItems({queueId,ids,rules,rev},send) {
      const estimateId=uid(); estimating.add(estimateId);
      let offset=0, input=0, output=0, seq=0;
      function next() {
        if(!estimating.has(estimateId)) return;
        const chunk = ids.slice(offset,offset+3).filter(id=>samples.has(id));
        const errors = chunk.filter(id=>failEstimate.has(id)).map(memoryError);
        const rows = chunk.filter(id=>!failEstimate.has(id)).map(id=>{
          const item=get(id).row, estimate=estimateImage(item,rules);
          if(estimate.predicted === "write" || estimate.predicted === "keepOriginal") {
            input += item.bytes; output += estimate.estimatedBytes ?? 0;
          }
          return estimate;
        });
        offset=Math.min(ids.length,offset+3);
        const frame:EstimateFrame={estimateId,queueId,rev,seq:++seq,rows,estimatedCount:offset,totalSelected:ids.length,
          sampledInputBytes:input,sampledOutputBytes:offset ? output:null,status:offset<ids.length ? "running":"completed",errors};
        send(frame);
        if(frame.status === "running") setTimeout(next,55); else estimating.delete(estimateId);
      }
      setTimeout(next,70);
      return {estimateId};
    },
    cancelEstimate:async(_queueId,id)=>{estimating.delete(id);},
    async getPreview(_queueId,id,rules,rev,maxEdge=768): Promise<PreviewResult> {
      const gen=++previewGeneration;
      const sample=get(id), before=await imageRef(sample,maxEdge,rev);
      const final=saved.get(id);
      if (final && sample.row.outputBytes!==null && final.rules===JSON.stringify(rules)) {
        const {estimate} = final;
        const after = estimate.predicted === "keepOriginal" ? before : await savedImageRef(final.url, estimate.width, estimate.height, maxEdge, rev);
        return {rev,before,after,estimate:{...estimate,estimatedBytes:sample.row.outputBytes},isFinal:true};
      }
      const {estimate:measured,blob}=await encoder(sample,rules,maxEdge);
      if (!blob) throw fail(measured.predicted === "write" ? "previewError" : measured.predicted, measured.note ?? "미리보기를 만들 수 없습니다.");
      if (gen!==previewGeneration) throw fail("canceled", "미리보기 요청이 변경되었습니다.");
      if (measured.predicted === "keepOriginal") return {rev,before,after:before,estimate:measured,isFinal:false};
      const next=URL.createObjectURL(blob);
      if(previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl=next;
      const zoom=Math.min(1,maxEdge/Math.max(measured.width,measured.height));
      return {rev,before,after:{url:next,rev,width:Math.max(1,Math.round(measured.width*zoom)),height:Math.max(1,Math.round(measured.height*zoom))},estimate:measured,isFinal:false};
    },
    async startBatch({planId,requestId,approvalId},send) {
      if(requests.has(requestId)) return {jobId:requests.get(requestId)!};
      requireIdle();
      const plan=plans.get(planId);
      if(!plan) throw fail("unknownPlan", "작업 계획을 다시 확인하세요.");
      requireRevision(revision,plan.expectedRevision);
      if ((plan.requiresReplaceApproval || plan.requiresOverwriteConfirm) && (!approvalId || approvalId !== approvals.get(planId))) {
        throw fail("approvalRequired", "파일을 교체하려면 확인이 필요합니다.");
      }
      approvals.delete(planId);
      const job:Job={id:uid(),plan,writtenPaths:new Set(),state:{state:"running",reason:null},seq:0,started:Date.now(),
        send,pending:[...plan.ids],results:new Map(),retry:false};
      for(const id of plan.ids) Object.assign(get(id).row,noOutput,{outcome:"queued"});
      if (jobs.size >= 20) {
        const oldest = jobs.keys().next().value!;
        jobs.delete(oldest);
        for (const [request, id] of requests) if (id === oldest) requests.delete(request);
      }
      jobs.set(job.id,job); requests.set(requestId,job.id); plans.delete(planId);
      emit(job,[]); void pump(job);
      return {jobId:job.id};
    },
    async retryFailed({jobId,ids,requestId},send) {
      if(requests.has(requestId)) return {jobId:requests.get(requestId)!};
      requireIdle();
      const j=jobs.get(jobId);
      if(!j) throw fail("unknownJob", "이전 실행을 찾을 수 없습니다.");
      const wanted = new Set(ids);
      const pending = [...j.results.values()].filter(row => row.outcome === "failed" && samples.has(row.id)
        && (!wanted.size || wanted.has(row.id))).map(row => row.id);
      if (!pending.length || (wanted.size && pending.length !== wanted.size)) {
        throw fail("invalidSelection", "실패한 항목만 다시 실행할 수 있습니다.");
      }
      for(const id of pending) { j.results.delete(id); Object.assign(get(id).row,noOutput,{outcome:"queued"}); }
      Object.assign(j,{pending,retry:true,send,state:{state:"running",reason:null}});
      requests.set(requestId,j.id);
      emit(j,[]); void pump(j);
      return {jobId:j.id};
    },
    async controlJob(jobId,action) {
      const j=jobs.get(jobId); if(!j) throw fail("unknownJob", "작업을 찾을 수 없습니다.");
      if(!["completed","canceled","canceling"].includes(j.state.state)) {
        const working=[...samples.values()].some(s=>s.row.outcome==="working");
        j.state={state:action === "pause" ? (working?"pausing":"paused") : action === "cancel" ? "canceling":"running",reason:null};
        emit(j,[]);
      }
      return j.state;
    },
    ackProgress:async()=>{},
    async openOutputFolder(jobId) {
      const j=jobId ? jobs.get(jobId) : null;
      const t=documentT();
      if(!j) throw fail("downloadOnlyAfterRun", t("errors.downloadOnlyAfterRun"));
      const result=document.createElement("dialog");
      result.setAttribute("aria-label",t("browser.downloadRegion"));
      const heading=document.createElement("h2");heading.textContent=t("browser.downloadTitle");result.append(heading);
      for (const row of j.results.values()) {
        const file=row.outputPath && exports.get(pathKey(row.outputPath));
        if(!file) continue;
        const link=document.createElement("a");link.href=file.url;link.download=file.name;link.textContent=file.name;
        const line=document.createElement("p");line.append(link);result.append(line);
      }
      const close=document.createElement("button");close.textContent=t("common.close"); close.onclick=()=>result.close();result.append(close);
      result.onclose=()=>result.remove();
      document.body.append(result);result.showModal();
    },
  };
  return Object.assign(backend,{importFiles});
}
