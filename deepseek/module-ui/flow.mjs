import { builderTheme } from './builder-theme.mjs'
import { renderSource, openProjectCode, projectCodeStyle } from './project-code.mjs'
import { createFlowDebugger, debugStyle } from './flow-debug.mjs'
import { accessStyle, validStateAccess, stateAccessEditor } from './flow-access.mjs'
import { changesStyle, stateChanges } from './flow-changes.mjs'
import { stateStyle, validStateFields, createStateEditor } from './flow-state.mjs'
import { createFlowSync } from './flow-sync.mjs'
import { feedbackEdges } from './flow-preview.mjs'

// Both the Workbench and Harness package this component. The standalone
// teaching example uses the same editor without the host transport.
export function mountFlow(container, { cwd, sessionId, signal, standalone = false, embedded = false, openDefaultKey, lesson }) {
  const shadow = container.shadowRoot ?? container.attachShadow({ mode: 'open' })
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(`
:host{display:block;container-type:inline-size;color-scheme:light;--ink:#1e293b;--muted:#64748b;--accent:#4053cd;--line:#dce2ed;--soft:#f5f7fb;--purple:#7854b9;--orange:#b06315;color:var(--ink);font:14px/1.5 system-ui,-apple-system,Arial,sans-serif}
*{box-sizing:border-box;min-width:0}
#editor{position:relative;margin:0 0 16px;height:clamp(600px,calc(100dvh - 200px),960px);border:1px solid var(--line);border-radius:14px;background:#fff;display:grid;grid-template-rows:auto auto minmax(0,1fr);overflow:hidden}
button,input,textarea,select{font:inherit;color:inherit;max-width:100%}
button,select{cursor:pointer}
button{border:1px solid var(--line);border-radius:8px;display:inline-flex;align-items:center;justify-content:center;gap:8px;background:white;padding:8px 12px;font-size:13px;font-weight:550;white-space:nowrap;line-height:1.4}
button:hover{background:var(--soft);border-color:#b9c5d8}
button:disabled{opacity:.42;cursor:default}
.primary,.primary:hover{color:white;background:var(--accent);border-color:var(--accent)}
.primary:hover{background:#3343ae}
.flat{padding:7px;border-color:transparent;background:none}
.flat:hover{background:#eff2fa;border-color:transparent}
input,textarea,select{display:block;width:100%;border:1px solid var(--line);background:white;border-radius:8px;padding:9px 10px;line-height:1.5;font-size:13px}
textarea{resize:vertical;min-height:110px}
button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
p,h1,h2,h3{margin:0}
h1{font-size:16px;letter-spacing:-.4px;font-weight:660}
h2{font-size:16px;letter-spacing:-.2px;font-weight:650}
h3{font-size:11px;letter-spacing:.08em;text-transform:uppercase;font-weight:640;color:var(--muted)}
small,.muted{color:var(--muted);font-size:12px}
[hidden]{display:none!important}
.row,header,.controls{display:flex;align-items:center;gap:9px}
#editor.embedded{height:var(--builder-height,max(520px,calc(100dvh - 180px)));margin:0;border-radius:12px}
:host([data-diagram-only]) #editor{grid-template-rows:minmax(0,1fr)}
:host([data-diagram-only]) #editor :is(header,#syncBar,#cycleBar,#inspector){display:none}
:host([data-diagram-only]) #editor>main{grid-row:1}
header{position:relative;z-index:5;padding:8px 12px;gap:6px;border-bottom:1px solid var(--line)}
header button{font-size:13px;min-height:36px;padding:7px 10px;gap:6px}
header .controls{gap:0;flex:none}
#projectActions{display:contents}
#moreProject,#projectActions .actionName,#projectActions .compactOnly{display:none}
#plan{margin-left:auto}
#runPrimary{border-radius:8px 0 0 8px}
#chooseRun{border-left-color:#ffffff60;border-radius:0 8px 8px 0;width:36px}
#chooseRun::after{content:'';width:7px;height:7px;border:solid currentColor;border-width:0 2px 2px 0;transform:translateY(-2px) rotate(45deg)}
#runOptions,#projectActions[data-open]{position:absolute;top:calc(100% - 3px);right:10px;padding:5px;border:1px solid var(--line);box-shadow:0 10px 24px #172a4a24;border-radius:12px;background:white;min-width:min(242px,94%);max-width:96%;z-index:6}
#runOptions{display:grid;gap:3px}
#runOptions button{display:grid;justify-items:start;gap:2px;justify-content:stretch;white-space:normal;text-align:left;border-color:transparent;padding:9px 12px}
#runOptions button[aria-pressed=true]{background:#edf1ff;color:#3044a9}
#runOptions small{font-weight:400}
#runOptions button:hover{border-color:var(--accent)}
#editor.standalone #runPrimary{border-radius:8px}
.i{width:17px;height:17px;flex:none;display:block}
#name{width:180px;font-size:14px;font-weight:600;padding:5px 7px;border-color:transparent;text-overflow:ellipsis}
#name:hover,#name:focus{border-color:var(--line)}
#open,#save{color:var(--muted)}
#cycleBar{padding:5px 18px;font-size:12px;background:#f6f3ff;color:#5a439c;border-bottom:1px solid #e0d9fa;flex-wrap:wrap}
#cycleBar label{margin-left:auto;display:flex;align-items:center;gap:8px;font-weight:600}
#cycleLimit{width:63px;font-size:12px;padding:3px 6px;border-color:#cec2f0}
.card .iteration{position:absolute;top:-12px;left:13px;border-radius:6px;background:#6244a5;color:white;font:600 13px/1.5 system-ui;padding:1px 9px}
#panel .iteration{font-size:13px;color:var(--purple);font-weight:650}
#cycleExample{background:#f6f3ff;border-color:#e0d9fa;color:#5a439c;padding:6px}
#forkExample{background:#edf6ff;border-color:#d3e6fb;color:#23568e;padding:6px}
#nestedExample{background:#edf9f7;border-color:#cfe9e5;color:#166762;padding:6px}
#approvalExample{background:#fff1f4;border-color:#f8d8e0;color:#9b3651;padding:6px 3px}
#cycleExample,#forkExample,#nestedExample,#approvalExample{font-size:12px;gap:6px}
@container(max-width:690px){#cycleBar{padding:4px 8px;gap:4px;font-size:11px}#cycleBar span{display:none}}
#syncBar{display:flex;align-items:center;gap:6px 12px;flex-wrap:wrap;padding:6px 18px;font-size:12px;background:#eff9f5;color:#226451;border-bottom:1px solid #d6eae2}
#syncBar strong{display:flex;align-items:center;gap:8px;font-weight:600;overflow-wrap:anywhere}
#syncBar strong::before{content:'';flex:none;width:7px;height:7px;border-radius:50%;background:currentColor}
#syncBar small{margin-left:auto}
#syncBar.warn{background:#fff5e3;color:#8f4b07}
#syncBar button,#syncBar select{padding:4px 8px;font-size:12px;width:auto;white-space:normal}
#syncBar button:last-child{margin-left:auto}
.card .code-mark{position:absolute;top:-9px;right:11px;background:#e8ecff;color:#3448ac;border:1px solid #ccd5ff;border-radius:6px;padding:1px 5px;font:600 11px/1.35 ui-monospace,monospace}
@container(max-width:690px){#syncBar{padding:6px 10px;gap:5px}#syncBar small{display:none}}
main{display:flex;position:relative;isolation:isolate;min-height:0}
aside{background:white;z-index:2;overflow:auto;scrollbar-width:thin}
#palette{position:absolute;inset:10px auto 10px 10px;width:min(238px,calc(100% - 20px));padding:12px;display:flex;flex-direction:column;gap:7px;border:1px solid var(--line);border-radius:12px;box-shadow:0 12px 30px #172a4a1a}
#palette .palette-heading{position:sticky;top:-12px;background:white;padding:5px 0;z-index:1}
#palette .palette-heading h2{flex:1}
#palette .item .icon{width:30px;height:30px}
#palette .examples{display:grid;gap:6px}
#palette h2,#palette h3{margin:0 5px}
#palette h3{margin:15px 5px 4px}
#palette .row{justify-content:space-between}
#palette .item{border-color:transparent;gap:11px;padding:7px 4px;justify-content:start;cursor:grab;width:100%;font-size:13px}
#palette .item:hover{border-color:var(--line)}
.item>.i{margin-left:auto;color:#9aaba7;width:15px}
.icon{display:inline-grid;place-items:center;width:34px;height:34px;flex:none;background:var(--wash,#e6f4ef);color:var(--tone,var(--accent));border-radius:9px}
.icon .i{width:19px;height:19px}
.loop{--wash:#dff7f2;--tone:#117966}
.parallel{--wash:#ebedff;--tone:#5653b9}
.fork{--wash:#e4f0ff;--tone:#275ea3}
.join{--wash:#d9f5f2;--tone:#126e70}
.subgraph{--wash:#e3f1fc;--tone:#276799}
.agent{--wash:#dcf4ea;--tone:#08785d}
.model{--wash:#eee8fc;--tone:#7754b2}
.tool{--wash:#fff0d9;--tone:#ab630d}
.approval{--wash:#fce7ec;--tone:#b94764}
.prompt{--wash:#e7f2ff;--tone:#3365ac}
.condition{--wash:#e8eafc;--tone:#5b5fc0}
.python{--wash:#def3fc;--tone:#21618a}
.router{--wash:#efe8ff;--tone:#7147a8}
.start,.end{--wash:#edf2f2;--tone:#455f5b}
#legend{margin-top:auto;padding:17px 4px 2px;display:grid;gap:10px;color:var(--muted);font-size:12px;border-top:1px solid var(--line)}
.sample{width:29px;height:0;border-bottom:2px solid #657c76}
.sample.dashed{border-bottom-style:dashed}
.sample.dotted{border-bottom:2px dotted #8469b8}
#viewport{flex:1;min-height:0;position:relative;overflow:hidden;background-color:#f7f9fc;background-image:radial-gradient(#ccd5e4 .9px,transparent 1px);background-size:20px 20px;touch-action:none;user-select:none;cursor:grab;outline:none}
#world{position:absolute;inset:0 auto auto 0;width:0;height:0;transform-origin:0 0}
#lines{position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible}
#lines .wire{cursor:pointer;pointer-events:stroke}
#lines .wire:is(:hover,:focus-visible)+path{stroke:var(--accent);stroke-width:3}
#lines .wire:focus-visible{outline:none}
#lines .insert{cursor:pointer}
#lines .insert:hover circle{stroke:var(--accent);fill:#e2f5ef}
#lines .feedback-label{cursor:pointer;font-size:14px;font-weight:650}
#lines .feedback-label:hover rect{stroke-width:2}
#lines .feedback.current .feedback-label rect{fill:var(--accent)}
#lines .feedback.current .feedback-label text{fill:white}
.card{position:absolute;border-radius:12px;border:1px solid #cbd5e1;background:#fff;box-shadow:0 2px 3px #20305208,0 5px 15px #2030520a;cursor:grab;display:flex;align-items:center;padding:15px;gap:11px;touch-action:none}
.card:hover{border-color:#7c8cdb;box-shadow:0 3px 14px #20305217}
.card.visited{border-color:#499f84;background:#f2fcf8}
.card.active,.card.playhead{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent),0 0 0 6px #dce3ff80,0 8px 20px #20305212}
.card.invalid{border-color:#ce5b36}
.card:is(.agent,.loop,.parallel,.subgraph){align-items:flex-start;padding:18px 16px}
.card strong{display:block;font-weight:650;letter-spacing:-.3px;font-size:max(15px,var(--label-size,12px));overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.card small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12px;margin-top:3px}
.card .icon{width:37px;height:37px}
.resources{position:absolute;bottom:0;left:0;right:0;border-top:1px solid var(--line);display:flex;text-align:center;padding:10px 0 14px;font-size:var(--label-size,12px);line-height:1.2;color:var(--muted)}
.resources span{flex:1}
#world[data-compact] .resources{padding:6px 0 11px}
#world[data-compact] .resources span:first-child{flex:.75}
.port{position:absolute;display:grid;place-items:center;width:14px;height:14px;background:white;border:2px solid var(--port,#58776e);border-radius:50%;padding:0;transform:translate(-50%,-50%);cursor:crosshair;outline:3px solid #fff}
.port::before{content:"";position:absolute;inset:-8px;border-radius:50%}
.port[data-type=model]{--port:#8655ce;border-radius:3px}
.port[data-type=tool]{--port:#b8761d;border-radius:3px}
.port:hover,.port.source,.port.match{background:var(--port,#517d6f);box-shadow:0 0 0 6px #b8dbce77;z-index:4}
.branch{position:absolute;right:16px;transform:translateY(-50%);font-size:var(--label-size,12px);font-weight:600;color:#40546c}
.card.approval,.card.condition{padding-right:46px}
.card.approval .port[data-name=revise]{--port:#7854b9}
.card.approval .port[data-name=revise]+.branch{color:#673ca5}
.card.approval .port[data-name=revise]::before{inset:-6px}
.card.condition strong,.card.approval strong{font-size:max(14px,var(--label-size,12px))}
.card:is(.router,.fork){align-items:flex-start;padding:11px 15px}
.card:is(.python,.router) small,.card:is(.router,.fork) .branch{font:12px/1.5 ui-monospace,monospace}
.card:is(.router,.fork) .branch{max-width:calc(100% - 32px);overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--tone);font-size:var(--label-size,12px);line-height:1.25}
.card.fork .branch{background:var(--wash);padding:1px 7px;border-radius:6px;font-weight:650}
.card:is(.router,.fork) .port[data-dir=out],.card.join .port[data-dir=in]{--port:var(--tone)}
.card:is(.router,.fork) .port::before{inset:-6px}
.card:is(.condition,.router) small,#world[data-compact] .card small{font-size:var(--label-size,12px);color:#50617a}
#world[data-compact] .card .icon{display:none}
#world[data-compact] .card.approval{align-items:flex-start;padding-top:22px}
#world[data-overview] .card{align-items:center;padding:12px}
#world[data-overview] .card strong{font-size:21px;white-space:normal;overflow-wrap:anywhere;line-height:1.2;max-height:2.4em}
#world[data-overview] .card :is(small,.resources,.branch,.code-mark){display:none}
#world[data-overview] .card:not(:hover,:focus-within) .port:not(.match,.source){opacity:0}
#world[data-overview] .insert:not(:hover,:focus-visible){opacity:0}
#viewBar,#zoom,#feedback,#status{position:absolute;z-index:1;cursor:default}
#bar,#zoom{display:flex;align-items:center;gap:2px;padding:4px;background:white;box-shadow:0 2px 7px #2030520a;border:1px solid var(--line);border-radius:10px;left:14px}
#viewBar{top:14px;left:14px;right:14px;display:flex;gap:6px;align-items:center;pointer-events:none}
#viewBar>*{pointer-events:auto}
#bar{flex:none}
#cameraTools{display:flex;align-items:center;gap:3px}
#bar #autoFollow[aria-pressed=true]{color:white;background:var(--accent)}
#replaySpeed{font-size:12px;width:auto;padding:5px 2px}
@container(max-width:1060px){#autoFollow span:last-child{display:none}}
@container(max-width:920px){#bar:has(#cameraTools:not([hidden])) #debugger span:last-child{display:none}}
#bar button,#zoom button{padding:7px;color:#465474;font-size:13px}
#bar #toolsMobile{background:var(--accent);color:white;gap:4px;padding-inline:10px;margin-right:3px}
#bar #toolsMobile:hover{background:#3343ae}
#quickTabs{display:flex;align-items:center;gap:2px;padding-left:4px;border-left:1px solid var(--line)}
#zoom{bottom:14px}
#zoom span{font-size:12px;width:43px;text-align:center;font-variant-numeric:tabular-nums}
@container(min-width:365px){#playback[hidden]~#zoom #fit::after{content:'Вписать'}}
#status{right:14px;bottom:14px;color:#237458;cursor:pointer;padding:7px 10px;font-size:12px;gap:5px}
#status.warn{color:#aa4120}
#playback{position:absolute;z-index:1;bottom:14px;left:218px;right:14px;max-width:765px;margin:auto;display:flex;align-items:center;gap:3px;padding:4px;background:white;border:1px solid var(--line);border-radius:11px;box-shadow:0 3px 12px #20305212;cursor:default;font-size:12px}
#playback:not([hidden])~#status{display:none}
#playback button{padding:7px;flex:none;font-size:12px}
#playback .track{flex:1;display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:1px 6px;margin:0 6px}
#playback .track b{font-variant-numeric:tabular-nums;font-weight:650;color:var(--accent)}
#replayName,#replayKeys{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#replayRange{grid-column:1/-1;accent-color:var(--accent);cursor:pointer;height:15px;margin:0;padding:0}
#playback #replayState{max-width:23%;color:#166452;background:#f2fbf8;border-color:#d3eae2;gap:5px}
#playback #replayState:hover{background:#e2f6ef}
#replayBranch,#replayCompare{color:#51368d;background:#f5f2ff;border-color:#dfd6f7}
#replayBranch:hover,#replayCompare:hover{background:#ece6ff}
#panel .branch-compare{display:grid;gap:9px}
#panel .branch-compare .branch-rest{order:1}
#panel .branch-compare :is(button,select){padding:6px 7px;font-size:13px}
#panel .branch-compare .branch-route{display:grid;grid-template-columns:1fr auto;gap:2px 6px;padding:8px 10px;text-align:left;background:var(--soft);color:var(--accent)}
#panel .branch-route .i{grid-column:2;grid-row:1/3}
#panel .branch-route:hover{border-color:var(--accent)}
#panel .branch-route strong{font-weight:600}
#panel .branch-compare .row{gap:6px}
#panel .branch-compare .row button{flex:1}
#panel .branch-compare .row button[aria-pressed=true]{color:#31449d;background:#edf0ff;border-color:#bac5ff}
#panel .branch-pickers,#panel .branch-diff{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:3px 6px}
#panel .branch-pickers label{gap:3px;color:var(--path-color)}
#panel .branch-pickers label::before{content:'';background:var(--path-color);height:3px;border-radius:2px}
#panel .branch-pickers select{color:var(--ink)}
#panel .branch-diff strong{grid-column:span 2;font:600 13px/1.5 ui-monospace,monospace}
#panel .branch-diff code{white-space:pre-wrap;max-height:126px;overflow:auto;line-height:1.5;font-size:13px;padding:6px 8px;border-radius:6px;background:var(--path-fill);color:var(--path-color)}
#panel .branch-diff small{grid-row:2}
#panel .branch-keys{display:flex;flex-wrap:wrap;gap:5px;max-height:88px;overflow:auto}
#panel .branch-keys button{font:13px/1.4 ui-monospace,monospace;padding:4px 7px}
@container(max-width:740px){
  #panel .branch-keys button{min-height:36px}
  #panel .branch-compare{gap:6px}
}
#panel .branch-keys button[aria-pressed=true]{background:#edf0ff;color:#31449d;border-color:#bac5ff}
#panel .branch-compare .compare-tip{font-size:12px;color:#51617b}
#editor.comparing #tabs{height:39px;gap:6px}
#editor.comparing #panel{padding:12px 14px}
#editor.comparing #expandCompare{margin-left:auto;border:1px solid var(--line);border-radius:6px;padding:4px 8px;color:var(--accent)}
#editor.comparing #tabs #closeInspector{margin-left:0}
#editor.comparing.expanded #inspector{flex-basis:54%}
#editor.comparing.expanded .branch-diff code{max-height:36vh}
@container(max-width:920px){
  #editor.comparing.expanded #inspector{position:absolute;inset:0;border:none;z-index:3}
}
@container(max-width:740px){
  #editor.comparing #panel{padding-block:8px}
  #panel .branch-compare{gap:5px}
  #panel .branch-compare .branch-route{padding-block:5px}
}
.card[data-compare]{border-color:var(--path-color);box-shadow:0 0 0 2px var(--path-color);background:var(--path-fill);cursor:pointer}
.card[data-compare] :is(small,.resources,.branch){color:#50617a}
.card[data-compare] .branch-tag{position:absolute;top:-13px;left:8px;display:flex;gap:4px;line-height:1.5;font-weight:600;font-size:var(--label-size,12px);white-space:nowrap}
.card[data-compare] .branch-tag span{padding:1px 6px;border-radius:6px;background:var(--path-color);color:white}
.card[data-compare] .branch-tag .delta{color:#184779;background:#fff;border:1px solid #8198b7;padding-block:0}
.card[data-cursor]{outline:3px solid #243556;outline-offset:4px}
#editor.comparing .card .port{pointer-events:none}
#editor.comparing .card .port:disabled{opacity:1}
#replayKeys{font-weight:450}
@container(max-width:740px){#playback{bottom:8px;right:8px;left:210px}}
@container (max-width:1240px){
  #replayBranch span:last-child,#replayCompare span:last-child{display:none}
}
@container (max-width:680px) or (741px <= width <= 1100px){
  #replayKeys,#replayFirst,#replayLast{display:none}
}
@container (max-width:590px) or (741px <= width <= 920px){
  #playback{left:58px}
  #playback:not([hidden])~#zoom>:not(#fit){display:none}
  #playback button{padding:5px}
}
@container(max-width:365px){
  #playback{left:6px;right:6px}
  #playback:not([hidden])~#zoom{display:none}
  #playback .track{margin:0 3px}
}
#feedback{bottom:68px;left:50%;transform:translateX(-50%);font-size:12px;width:max-content;max-width:90%;text-align:center;pointer-events:none}
#feedback.note{background:var(--ink);color:white;padding:9px 14px;border-radius:8px}
#inspector{flex:0 0 clamp(325px,30%,390px);border-left:1px solid var(--line);scroll-padding-top:48px}
#tabs{display:flex;align-items:center;gap:8px;padding:0 10px;border-bottom:1px solid var(--line);position:sticky;top:0;background:white;z-index:1;overflow-x:auto;scrollbar-width:thin}
#tabs button{flex:none;border:none;background:none;border-radius:0;padding:12px 0 10px;color:var(--muted);font-size:13px;border-bottom:2px solid transparent}
#tabs button:hover{color:var(--ink)}
#tabs .on{color:var(--accent);border-color:var(--accent)}
#tabs #closeInspector{margin-left:auto;border-radius:6px;padding:5px;border:none}
#tabs #closeInspector:hover{background:var(--soft)}
#panel .endpoints{display:grid;gap:5px}
#panel .endpoints button{justify-content:start;text-align:left;padding:7px 8px}
#panel .endpoints .icon{height:26px;width:26px}
#panel .endpoints small{margin-left:auto}
#panel{display:grid;gap:14px;padding:18px;overflow-wrap:anywhere}
#panel label{display:grid;gap:6px;font-size:13px;font-weight:570}
#panel label>*{font-weight:400}
#panel p{font-size:13px;overflow-wrap:anywhere}
#panel .note{padding:12px;background:#f2f7f5;border-radius:9px;color:#496961;font-size:12px}
#panel .delete{color:#a8423e;border-color:transparent;justify-content:flex-start;padding-left:1px}
#panel .delete:hover{background:#fff4f3}
#panel .relation{display:flex;align-items:center;justify-content:space-between;gap:6px}
#panel .relation button:first-child{width:100%;white-space:normal;overflow-wrap:anywhere;justify-content:flex-start;text-align:left;padding:7px 8px}
#panel .relation button:last-child{flex:none}
#panel .relation .icon{width:26px;height:26px}
#panel .relation .i{width:15px;height:15px}
#panel .list{display:grid;gap:7px}
#panel .error{background:#fff3ec;color:#a34c29;white-space:normal;text-align:left;justify-content:flex-start}
#panel .title{overflow-wrap:anywhere}
pre{margin:0;padding:14px;background:#152e2a;color:#daeee5;font:13px/22px ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;border-radius:11px;user-select:text}
.tok-keyword{color:#d8b5ff}
.tok-builtin,.tok-number{color:#ffbc83}
.tok-name{color:#88ceff}
.tok-string{color:#a7e6ac}
.tok-comment{color:#9eb8bc;font-style:italic}
.tok-key{color:#8edfff}
.tok-decorator{color:#ffcf74}
.tok-operator{color:#8fe2d7}
#panel .result{border-left:2px solid #58a890;padding-left:10px;white-space:pre-wrap}
#panel .pill{color:var(--accent);font-weight:580;font-size:12px}
#actions{display:grid;gap:6px}
#actions button{justify-content:start;padding:5px 8px}
#actions .icon{width:28px;height:28px}
#goTo{display:none;margin-left:auto;max-width:180px;padding:9px 5px}
@container(min-width:741px){
  #world[data-focused]~#viewBar #goTo{display:block}
}
@container(max-width:850px){
  header{padding:8px}
  header button{padding:7px}
  #projectCodeButton span:last-child{display:none}
  #name{width:140px}
}
@container(max-width:740px){
  main{flex-direction:column}
  #viewport{min-height:min(248px,60%)}
  #inspector{flex:0 1 clamp(185px,calc(100% - 420px),42%);border:0;border-top:1px solid var(--line)}
  #panel{padding:14px}
  #editor:is(.schema,.debugging,.deep,.comparing,:has(.run-status)) #inspector{flex-basis:48%}
  #editor:has(.run-status) #panel{gap:8px;padding-block:10px}
  #viewBar{top:8px;left:8px;right:8px}
  #zoom{bottom:8px;left:8px}
  #status{right:8px;bottom:8px}
  #goTo{display:block;max-width:160px}
}
@container(max-width:670px){
  header{gap:4px;padding:5px 6px}
  #name{flex:1;width:auto;padding-inline:3px}
  #moreProject{display:flex;order:1;min-width:34px;letter-spacing:1px}
  #projectActions{display:none}
  #projectActions[data-open]{display:grid;gap:3px}
  #projectActions button{width:100%;justify-content:start;padding-inline:12px;color:var(--ink)}
  #projectActions .actionName{display:inline}
  #runPrimary .i,#bar #debugger span:last-child{display:none}
  #runPrimary{padding-inline:7px}
  #chooseRun{width:32px}
  #bar button,#zoom button{padding:6px}
  #goTo{font-size:13px}
}
@container(max-width:550px){#quickTabs{display:none}#projectActions .compactOnly{display:flex}}
@container(max-width:470px){#bar #toolsMobile span:last-child{display:none}}
@container(max-width:450px){
  #bar button,#zoom button{padding:5px}
  #bar #toolsMobile{padding-inline:7px}
  #goTo{padding:7px 4px}
  #tabs{gap:8px;padding:0 8px}
  #status{font-size:11px;padding:5px}
  #zoom span{width:35px}
  #panel{padding:12px}
}
@container(max-width:335px){
  #tabs{gap:5px;padding:0 5px}
  #tabs button{font-size:11px}
  #bar button,#zoom button{padding:4px}
  #zoom,#bar{gap:0}
  #goTo{font-size:12px}
  #status{max-width:39%;white-space:normal}
  header .controls button{font-size:12px}
}
#panel .inside{width:100%;display:block;background:#f4f8f7;border-radius:8px;margin-top:8px}
#panel .inside rect{fill:white;stroke:#abcfc4}
#panel .inside text{font:550 11px system-ui;fill:#21483e;text-anchor:middle;dominant-baseline:middle}
@media(max-height:980px){
  #palette{padding:10px;gap:4px}
  #palette h3{margin:9px 5px 4px}
  #palette .item{padding:4px}
  #palette .item .icon{width:28px;height:28px}
  #legend{padding-top:10px;gap:6px}
}
#editor.standalone{height:100dvh;margin:0;border:0;border-radius:0}
#toggle{width:100%;display:flex;flex-wrap:wrap;gap:5px 16px;text-align:left;justify-content:start;padding:13px 18px;margin:15px 0;color:#145344;background:#e6f7f1;border:1px solid #c6e7dc;border-radius:12px}
#toggle strong{font-size:16px;letter-spacing:-.3px}
#toggle span{font-weight:450}
#toggle b{margin-left:auto;color:var(--accent)}
#toggle:hover{background:#dbf4ea}
#panel summary{font-size:13px;cursor:pointer;font-weight:600}
#panel details{display:grid;gap:8px;font-size:12px}
#panel details[open] summary{margin-bottom:8px}
#panel li{overflow-wrap:anywhere}
#panel ul{padding-inline-start:18px;margin:2px 0}
#panel .spread{justify-content:space-between;flex-wrap:wrap}
#panel .stack{display:grid;gap:9px}
#panel .state{padding:10px 12px;background:#eff8f5;border-radius:9px}
#panel .code{font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
#panel .compact{padding:7px 8px;font-size:12px}
#panel .caution{color:#8f4b07;background:#fff2df}
#panel .step{font-variant-numeric:tabular-nums}
#panel .run-status{display:flex;align-items:center;gap:7px;color:var(--orange);font-size:15px}
#panel .run-status[data-status=completed]{color:#166452}
#panel .run-status[data-status=paused]{color:var(--purple)}
#panel .title:has(.run-status){flex-wrap:wrap;justify-content:space-between;gap:4px 8px}
#panel .run-decision{padding:7px 10px}
#panel .step .state{gap:5px}
#panel .step .state .result{font-size:14px;user-select:text}
#panel .step .step-caption{color:var(--muted);font-size:13px;gap:6px}
#panel .step .row button{flex:1}
#panel .row{flex-wrap:wrap}
#panel .relation{flex-wrap:nowrap}
#panel .result{max-height:200px;overflow:auto}
#panel button{white-space:normal;overflow-wrap:anywhere}
#pending{position:absolute;inset:0;display:grid;place-items:center;z-index:20;background:#f7fbfaad}
#pending:empty{display:none}
#pending span{padding:14px 22px;background:#154237;color:#fff;border-radius:10px}
@container(max-width:920px){
  #editor:not(.standalone,.embedded){height:max(740px,calc(100dvh - 160px))}
  #panel .step .row button{flex:none}
  #panel .step .row{justify-content:space-between}
}
.paid{background:#3454d1;color:#fff;border-color:#3454d1}
.paid:hover{background:#213ea8;border-color:#213ea8}
#panel .stop{color:#ab3028;background:#fff2ef;border-color:#f5c2ba}
#panel .run-source{padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:#f8faf9}
#panel .run-source select{padding:6px 8px;font-size:12px}
#panel .run-source button{padding:4px 6px;font-size:12px}
#panel label.trust{display:flex;align-items:center;gap:8px;cursor:pointer}
#panel .trust input{width:16px;height:16px;margin:0;accent-color:var(--accent);flex:none}
#panel .run-source small{overflow-wrap:anywhere}
#panel .billing{color:#77420e;background:#fff5e3;border:1px solid #f4d7ab;font-size:12px}
#panel .deep-key{color:#2c705f;font-size:12px}
#panel .deep-key.missing{color:#923e1c}
#panel .key-buttons{gap:4px}
#panel .key-buttons button{padding:5px 7px;font-size:12px}
#panel .key-buttons button:first-child{color:#31449e;background:#f4f6fd;border-color:#cdd5f6}
#panel .key-buttons button:first-child:hover{background:#e8edff}
#panel .events{display:grid;gap:6px;margin:0;padding:0;list-style:none;font-size:12px;max-height:175px;overflow:auto}
#panel .events li{border-left:2px solid #b5c5ee;background:#f4f6fd;padding:6px 9px;border-radius:0 6px 6px 0}
#panel .events small{display:block;color:#344b9f;white-space:pre-wrap}
#panel #streamText{margin:0;display:grid;gap:6px;max-height:220px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
#panel #streamText p{border-left:2px solid #536ded;padding:3px 8px;line-height:1.55}
#panel #streamText:empty{display:none}
#panel #streamStage{font-variant-numeric:tabular-nums;color:#31449e}
.card.in-flight{border-color:#415bdb;box-shadow:0 0 0 3px #4966db,0 0 0 8px #6174ef22;background:#f4f6ff}
.card .lane{position:absolute;top:-13px;left:10px;border:1px solid #90a2e8;background:#edf0ff;color:#3448ac;border-radius:6px;padding:2px 7px;font:600 12px/1.45 system-ui;max-width:72%;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.card .lane+.iteration{top:auto;bottom:-12px;left:50%;transform:translateX(-50%);white-space:nowrap;font-size:11px;padding:1px 5px}
.card.needs-review{cursor:pointer;border-color:#c25b18;background:#fff9ed;box-shadow:0 0 0 3px #f7af48,0 0 0 8px #f7af4824}
.card.needs-review.active{box-shadow:0 0 0 4px #b64817,0 0 0 10px #f7af4833}
.card.needs-review .lane{max-width:54%;background:#fff4d8;color:#8c420b;border-color:#eaaa52}
.card .review-button{position:absolute;right:9px;top:-16px;background:#a8410c;color:white;border:2px solid white;padding:4px 11px;font-size:14px;line-height:1.35;border-radius:9px;font-weight:650}
.card .review-button:hover{background:#80320d}
#panel .branch-row[data-state=paused]{border-left-color:#d17018;background:#fff8e9}
#panel .branch-row[data-state=paused] b small{color:#98420a}
#panel .review{display:grid;gap:8px;padding:10px;border:1px solid #ecc890;border-radius:10px;background:#fff9ef;min-width:0}
#panel .review label{color:#8e400f;min-width:0}
#panel .review .result{max-height:208px;overflow:auto;user-select:text}
#panel .review .row{gap:6px}
#panel .review button{padding:8px 9px;white-space:normal;line-height:1.35}
#panel .review .row button{flex:1}
#panel .review .review-revise{background:#f6f1ff;border-color:#dbcff6;color:#63399b}
#panel .review .review-revise:hover{background:#ede4ff}
#panel .review .review-edit{border-color:#e5cea6;color:#844418}
#panel .review textarea{min-height:84px;resize:vertical;font-size:13px;font-weight:400}
#panel .review .review-warning{color:#a63625}
#panel .review [hidden]{display:none}
#panel .review .review-cancel{padding:4px}
#panel .review .review-meta{display:flex;align-items:center;justify-content:space-between;gap:6px}
#panel .review-note{background:#f5f0ff;border-left:3px solid #9777d0;padding:9px;color:#523087;white-space:pre-wrap;border-radius:4px;max-height:178px;overflow:auto}
.card.in-flight .lane{color:white;background:#4056bf;border-color:#4056bf}
#panel .branch-monitor{display:grid;gap:6px;padding:10px;border:1px solid #dfe4f3;border-radius:10px;background:#f6f8fd;font-size:12px}
#panel .branch-monitor[hidden]{display:none}
#panel .branch-monitor>strong{display:flex;justify-content:space-between;align-items:center;color:#354b87;font-size:12px;gap:5px}
#panel .branch-monitor .lanes{display:grid;gap:6px;max-height:276px;overflow:auto}
#editor.streaming #panel .branch-monitor .lanes{max-height:340px}
#editor.streaming #panel .lanes:has(.nested) .branch-row p{max-height:1.55em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#editor.streaming #panel .lanes:has(.nested) .branch-row{padding-block:5px}
#panel .branch-row{padding:7px 9px;width:100%;display:grid;gap:3px;white-space:normal;text-align:left;justify-content:stretch;background:white;border-radius:7px;border:1px solid #dde4ee;border-left:3px solid #c1cbd9;font-size:12px;font-weight:450;overflow-wrap:anywhere}
#panel .branch-row[data-state=running]{border-left-color:#415bdb}
#panel .branch-row[data-state=done]{border-left-color:#0e8867}
#panel .branch-row[data-state=exhausted]{border-left-color:#bf6116}
#panel .branch-monitor .nested-title{display:flex;justify-content:space-between;font-size:12px;color:#61489f;gap:6px;margin-left:10px;overflow-wrap:anywhere}
#panel .branch-row.nested{margin-left:10px;width:calc(100% - 10px);background:#faf9ff}
#panel .branch-row b{overflow-wrap:anywhere}
#panel .branch-row b small,.nested-title span{flex:none}
#panel .branch-row.current{outline:2px solid #7789d9;outline-offset:-2px}
#panel button.branch-row:hover{background:#edf1ff}
#panel .branch-row b{display:flex;align-items:center;justify-content:space-between;gap:4px;color:#334972}
#panel .branch-row b small{font-weight:550;white-space:nowrap;font-size:11px}
#panel .branch-row[data-state=running] b small{color:#3448ac}
#panel .branch-row[data-state=done] b small{color:#08785d}
#panel .branch-row p{font-size:12px;line-height:1.45;max-height:4.35em;overflow:auto;white-space:pre-wrap}
#editor.streaming #tabs,#editor.streaming .insert,#editor.streaming #bar>:not(#cameraTools),#editor.streaming #goTo{display:none}
#editor.streaming #status{cursor:default}
#editor.streaming .card.active,#editor.streaming .card.calling{border-color:#3753d1;box-shadow:0 0 0 2px #3753d1,0 0 0 6px #b5c3ff80}
#editor.deep #panel{gap:10px}
#editor.deep #panel textarea{min-height:74px}
#editor.deep #panel details{overflow-wrap:anywhere}
#editor.deep #panel .stack{gap:8px}
#editor.deep #panel .hero{margin:0;font:650 15px/1.3 system-ui}
${stateStyle}
${accessStyle}
${changesStyle}
${standalone ? '' : projectCodeStyle + debugStyle}
${builderTheme}
`)
  shadow.adoptedStyleSheets = [sheet]
  // Static shell only. Imported documents and response values are never HTML.
  shadow.innerHTML = `
<button type="button" id="toggle" aria-expanded="false" aria-controls="editor">
  <strong>Конструктор агентов</strong><span>LangChain · Схема и Python</span><b>Открыть  →</b>
</button>
<div id="editor" lang="ru" hidden>

<header>
 <input id="name" aria-label="Имя схемы" maxlength="64">
 <input id="file" type="file" accept=".json,application/json" hidden>
 <button id="projectCodeButton" title="Код проекта" aria-label="Код проекта" aria-haspopup="dialog"><span data-icon="code"></span><span>Код проекта</span></button>
 <button id="moreProject" class="flat" aria-label="Меню проекта" aria-controls="projectActions" aria-expanded="false" title="Меню проекта">•••</button>
 <div id="projectActions">
  <button id="open" class="flat" title="Открыть файл схемы" aria-label="Открыть файл схемы"><span data-icon="folder"></span><span class="actionName">Открыть файл схемы</span></button>
  <button id="save" class="flat" title="Скачать JSON" aria-label="Скачать JSON"><span data-icon="download"></span><span class="actionName">Скачать JSON</span></button>
  <button id="projectState" class="compactOnly flat">Схема State</button>
  <button id="projectPython" class="compactOnly flat">Пример Python</button>
  <button id="plan" title="Проверить и показать план создания проекта">План проекта</button>
 </div>
 <div class="controls">
  <button id="runPrimary" class="primary" title="Открыть запуск с тестовой моделью без API-ключа"><span data-icon="play"></span><span>Запустить в Lab</span></button>
  <button id="chooseRun" class="primary" aria-label="Режим запуска" title="Выбрать Lab или DeepSeek" aria-controls="runOptions" aria-expanded="false"></button>
  <div id="runOptions" role="group" aria-label="Выбор модели" hidden>
   <button id="test" aria-pressed="true" aria-label="Запуск в Lab"><strong>Lab · тестовая модель</strong><small>Без ключа и оплаты API</small></button>
   <button id="deepseek" aria-pressed="false" aria-label="Запуск с DeepSeek"><strong>DeepSeek · платный API</strong><small>Нужны ключ и подтверждение</small></button>
  </div>
 </div>
</header>
<div>
 <div id="syncBar" role="status" hidden></div>
 <div id="cycleBar" class="row" hidden>
  <strong class="row"><i data-icon="loop"></i><b id="cycleCount"></b></strong>
  <span>Лимит действует отдельно для каждого блока, включая первый проход.</span>
  <label>Лимит итераций<input type="number" id="cycleLimit" min="1" max="50" step="1" required></label>
 </div>
</div>
<main>
 <aside id="palette" aria-label="Палитра блоков" hidden>
  <div class="row palette-heading"><h2>Блоки</h2><button class="flat" id="closePalette" title="Закрыть палитру" data-icon="close"></button></div>
  <div id="library"></div>
  <div class="row"><h3>Примеры</h3><button class="flat" id="reset" title="Загрузить исходный пример" data-icon="reset"></button></div>
  <div class="examples">
  <button id="cycleExample" title="Загрузить схему с тремя проходами"><span data-icon="loop"></span>Пример цикла</button>
  <button id="forkExample" title="Загрузить две параллельные ветки с объединением"><span data-icon="fork"></span>Пример ветвления</button>
  <button id="nestedExample" title="Загрузить две группы веток с условием и циклом"><span data-icon="nested"></span>Пример вложения</button>
  <button id="approvalExample" title="Загрузить два независимых согласования во вложенных ветках"><span data-icon="approval"></span>Пример согласования</button>
  </div>
  <div id="legend">
   <div class="row"><span class="sample"></span>Порядок шагов</div>
   <div class="row"><span class="sample dashed"></span>Условный переход</div>
   <div class="row"><span class="sample dotted"></span>Ресурсы агента</div>
   <button id="empty">Новая схема</button>
  </div>
 </aside>
 <section id="viewport" tabindex="0" aria-label="Холст конструктора">
  <div id="world"><svg id="lines" xmlns="http://www.w3.org/2000/svg"></svg><div id="nodes"></div></div>
  <div id="viewBar">
  <div id="bar">
   <button id="toolsMobile" aria-label="Блоки" aria-controls="palette" aria-expanded="false" title="Добавить блок"><span data-icon="plus"></span><span>Блоки</span></button>
   <button id="undo" title="Отменить" class="flat" data-icon="undo"></button>
   <button id="redo" title="Повторить" class="flat" data-icon="redo"></button>
   <div id="quickTabs">
    <button id="quickState" class="flat" title="Схема State и редьюсеры">State</button>
    <button id="quickPython" class="flat" title="Учебный фрагмент выбранного блока">Пример Python</button>
   </div>
   <button id="debugger" aria-label="Отладчик" title="Отладчик LangGraph · точки останова и State"><span data-icon="debug"></span><span>Отладчик</span></button>
   <div id="cameraTools" hidden>
    <button id="autoFollow" class="flat" aria-label="Автоследование" aria-pressed="false" title="Следить за активным блоком"><span data-icon="follow"></span><span>Автоследование</span></button>
    <select id="replaySpeed" aria-label="Скорость показа" title="Скорость показа. Агент продолжает выполняться независимо.">
     <option value="0.5">0,5×</option><option value="1" selected>1×</option><option value="2">2×</option><option value="4">4×</option>
    </select>
   </div>
  </div>
  <select id="goTo" aria-label="К блоку"></select>
  </div>
  <div id="playback" role="group" aria-label="История выполнения" hidden>
   <button id="replayFirst" class="flat" data-icon="first" title="В начало"></button>
   <button id="replayBack" class="flat" data-icon="previous" title="Шаг назад"></button>
   <button id="replayPlay" class="primary" data-icon="play" title="Воспроизвести"></button>
   <button id="replayNext" class="flat" data-icon="next" title="Шаг вперёд"></button>
   <button id="replayLast" class="flat" data-icon="step" title="В конец"></button>
   <div class="track">
    <b id="replayCount"></b><span id="replayName"></span>
    <input id="replayRange" type="range" min="0" step="1" aria-label="Шаг выполнения">
   </div>
   <button id="replayState" aria-label="Показать State выбранного шага">State<span id="replayKeys"></span></button>
   <button id="replayBranch" aria-label="Ветка отсюда" title="Ветка отсюда"><span data-icon="fork"></span><span>Ветка отсюда</span></button>
   <button id="replayCompare" aria-label="Сравнить ветки" title="Сравнить ветки" hidden><span data-icon="parallel"></span><span>Сравнить</span></button>
  </div>
  <button id="status"></button>
  <div id="zoom"><button class="flat" id="minus" data-icon="minus" title="Уменьшить"></button><span id="scale"></span><button class="flat" id="plus" data-icon="plus" title="Увеличить"></button><button class="flat" id="one" data-icon="one" title="Масштаб 100%"></button><button id="fit" title="Показать всю схему" class="flat" data-icon="fit"></button></div>
  <div id="feedback" aria-live="polite"></div>
 </section>
 <aside id="inspector" hidden aria-label="Подробности"><div id="tabs"></div><div id="panel"></div></aside>
</main>

 <div id="pending" role="status"></div>
</div>`
  const editor = shadow.querySelector('#editor')
  const $=q=>shadow.querySelector(q)
  const paths={
   follow:'M12 2v5M12 17v5M2 12h5M17 12h5M12 4a8 8 0 1 1 0 16a8 8 0 1 1 0-16M12 11v2',
   debug:'M8 6h8v3H8z M6 9h12v5a6 6 0 0 1-12 0z M12 13v7 M9 6L7 3M15 6l2-3 M6 10L3 7m3 7H2m5 3-4 3 M18 10l3-3m-3 7h4m-5 3 4 3',
   step:'M5 5l10 7-10 7z M19 5v14',
   first:'M19 5L9 12l10 7z M5 5v14',pause:'M8 5v14M16 5v14',
   previous:'M15 5l-7 7 7 7',next:'M9 5l7 7-7 7',
   code:'M7 6l-6 6 6 6M17 6l6 6-6 6M14 3l-4 18',
   edit:'M15 5l4 4M3 21l5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L4 16z',
   save:'M3 3h13l5 5v13H3zM7 3v6h9V3M7 21v-8h10v8',
   copy:'M9 9h12v12H9zM5 15H3V3h12v2',
   wrap:'M3 5h18M3 11h14a4 4 0 0 1 0 8h-5m3-3-3 3 3 3M3 19h4',
   logo:'M9 5h4a5 5 0 0 1 5 5v4M15 19h-4a5 5 0 0 1-5-5v-4M3 2h6v6H3zM15 16h6v6h-6z',
   start:'M7 4l13 8-13 8z', end:'M5 5h14v14H5z M9 9h6v6H9z',
   prompt:'M5 5h14M5 10h14M5 15h9M5 20h6',
   loop:'M4 10V7a3 3 0 0 1 3-3h12l-3-3M20 14v3a3 3 0 0 1-3 3H5l3 3M19 4l-3 3M5 20l3-3',
   parallel:'M2 12h3M5 12V6h4M5 12v6h4M9 3h6v6H9zM9 15h6v6H9zM15 6h4v12h-4M19 12h3',
   fork:'M3 12h4a5 5 0 0 0 5-5v0a2 2 0 0 1 2-2h7M17 1l4 4-4 4M7 12a5 5 0 0 1 5 5v0a2 2 0 0 0 2 2h7M17 15l4 4-4 4',
   nested:'M2 12h4V7h6V3h9M12 7v4h9M6 12v7h15M18 16l3 3-3 3',
   join:'M3 5h4a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H3M11 12h10M17 8l4 4-4 4',
   subgraph:'M2 3h20v18H2zM5 8h5v5H5zM10 10.5h3v3h1M14 11h5v5h-5z',
   agent:'M6 7h12a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3zM12 3v4M8 12v2M16 12v2M1 12h2M21 12h2',
   model:'M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5',
   tool:'M14 6a5 5 0 0 0-5.8 6.3L3 17.5A2.5 2.5 0 1 0 6.5 21l5.2-5.2A5 5 0 0 0 18 10l-3.5 3.5-4-4z',
   condition:'M4 5h5v14H4M9 12h5V5h6M14 12v7h6M17 2l3 3-3 3M17 16l3 3-3 3',
   python:'M7 6l-6 6 6 6M17 6l6 6-6 6M14 3l-4 18',
   router:'M3 12h18M18 9l3 3-3 3M7 12l7-8h6M17 1l3 3-3 3M7 12l7 8h6M17 17l3 3-3 3',
   approval:'M12 2l8 3v6c0 6-5 9-8 11-3-2-8-5-8-11V5zM8 11l3 3 5-5',
   folder:'M3 5h7l2 3h9v12H3zM3 11h18',download:'M12 3v12M7 10l5 5 5-5M4 16v4h16v-4',
   play:'M6 4l13 8-13 8z',minus:'M5 12h14',plus:'M5 12h14M12 5v14',
   undo:'M9 5l-6 6 6 6M3 11h11a6 6 0 0 1 6 6v2',redo:'M15 5l6 6-6 6M21 11H10a6 6 0 0 0-6 6v2',
   fit:'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5M9 9h6v6H9z',
   one:'M5 9l2-2v10M17 9l2-2v10M12 10v.01M12 14v.01',
   reset:'M4 10a8 8 0 1 1 1 7M4 4v6h6',drag:'M8 6h.1M16 6h.1M8 12h.1M16 12h.1M8 18h.1M16 18h.1',
   check:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-5',
   trash:'M3 6h18M6 6l1 15h10l1-15M9 6V3h6v3M10 10v7M14 10v7',
   close:'M6 6l12 12M6 18L18 6',warning:'M12 3L2 21h20zM12 9v4M12 17v.1'
  }
  function svg(tag,attrs={},parent){
   const item=document.createElementNS('http://www.w3.org/2000/svg',tag)
   for(const [k,v] of Object.entries(attrs))item.setAttribute(k,v)
   parent?.append(item)
   return item
  }
  function icon(name){
   const graphic=svg('svg',{class:'i',viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':name==='drag'?3:1.8,'stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':true})
   svg('path',{d:paths[name]},graphic)
   return graphic
  }
  for(const item of shadow.querySelectorAll('[data-icon]')){
   item.append(icon(item.dataset.icon))
   if(item.title)item.setAttribute('aria-label',item.title)
  }
  function el(tag,cls='',txt=''){const item=document.createElement(tag);item.className=cls;item.textContent=txt;return item}
  function btn(txt,click,cls='',symbol){
   const b=el('button',cls,txt);b.onclick=click;if(symbol)b.prepend(icon(symbol));return b
  }
  function emblem(kind){const item=el('span','icon '+kind);item.append(icon(kind));return item}
  const defs={
   start:['Начало',166,86,{}],end:['Ответ',158,86,{}],
   loop:['Цикл',226,134,{instructions:'Уточняй и улучшай текст. Закончив, напиши «готово».',max_rounds:3,iterations:3,until:'готово'}],
   parallel:['Параллельно',226,134,{instructions:'Рассмотри факты.',second_instructions:'Предложи решение.',max_rounds:3,merge:'join'}],
   fork:['Разветвление',226,114,{branches:['a','b']}],
   join:['Объединение',222,86,{merge:'join'}],
   subgraph:['Подграф',226,134,{instructions:'Напиши черновик ответа.',second_instructions:'Отредактируй черновик и верни итоговый ответ.',max_rounds:3}],
   agent:['Агент',222,134,{instructions:'Отвечай кратко и по существу.',max_rounds:3}],
   model:['Модель',204,90,{provider:'fake',model:'fake'}],
   tool:['Инструмент',204,90,{name:'lookup'}],
   prompt:['Промпт',190,86,{template:'Ответь на вопрос: {question}'}],
   condition:['Условие',213,110,{field:'question',operator:'contains',value:'возврат'}],
   approval:['Согласование',246,110,{prompt:'Одобрить ответ?'}],
   python:['Узел Python',222,86,{action:''}],
   router:['Роутер',246,114,{router:'',branches:['yes','no']}],
  }
  const composites = ['loop','parallel','subgraph']
  const agentKind = k => k === 'agent' || composites.includes(k)
  const pythonKinds = ['python','router']
  const usesPython = () => flow.nodes.some(n => pythonKinds.includes(n.kind))
  const namedOutputs = n => n?.kind === 'router' || n?.kind === 'fork'
  const isDecision = n => n.kind === 'condition' || n.kind === 'approval'
  const branchStep = kind => agentKind(kind) || ['prompt','python'].includes(kind)
  const canRoute = kind => branchStep(kind) || kind==='start' || kind==='join'
  let pythonEnabled = false
  const merges = {join:'Соединить ответы',first:'Первый ответ',last:'Второй ответ'}
  const joinChoices = {...merges,last:'Последний ответ'}
  const titles={exhausted:'Лимит модели',next:'Далее',flow:'Вход',model:'Модель',tool:'Инструменты',approve:'Да',reject:'Нет',revise:'Доработка',yes:'Да',no:'Нет'}
  const outputTitle = (n, port) => namedOutputs(n) || !Object.hasOwn(titles,port) ? port : titles[port]
  const example={
    "flow_version": 1,
    "name": "support-bot",
    "nodes": [
      { "id": "start", "kind": "start", "label": "Начало", "config": {} },
      {
        "id": "agent",
        "kind": "agent",
        "label": "Ассистент",
        "config": {
          "instructions": "Отвечай на вопросы о магазине по-русски. Проверяй часы работы и условия возврата по справочнику. Если данных не хватает, задай уточняющий вопрос.",
          "max_rounds": 3
        }
      },
      { "id": "end", "kind": "end", "label": "Ответ", "config": {} },
      {
        "id": "model",
        "kind": "model",
        "label": "Модель",
        "config": { "provider": "deepseek", "model": "deepseek-flash" }
      },
      { "id": "tool", "kind": "tool", "label": "Справочник", "config": { "name": "lookup" } }
    ],
    "edges": [
      { "from": "start", "out": "next", "to": "agent", "in": "flow" },
      { "from": "agent", "out": "next", "to": "end", "in": "flow" },
      { "from": "model", "out": "model", "to": "agent", "in": "model" },
      { "from": "tool", "out": "tool", "to": "agent", "in": "tool" }
    ],
    "layout": {
      "start": { "x": 36, "y": 172 },
      "agent": { "x": 292, "y": 148 },
      "end": { "x": 610, "y": 172 },
      "model": { "x": 139, "y": 397 },
      "tool": { "x": 448, "y": 397 }
    }
  }
  // The example takes three passes in Lab with only one model call.
  const cycleExample = {
    flow_version: 1, name: 'loop-demo', max_iterations: 5,
    nodes: [
      example.nodes[0],
      {id:'agent',kind:'agent',label:'Черновик',config:{instructions:'Дай короткий ответ на вопрос.',max_rounds:1}},
      example.nodes[3],
      {id:'mark',kind:'prompt',label:'Добавить ✓',config:{template:'{text} ✓'}},
      {id:'check',kind:'condition',label:'Три отметки?',config:{field:'text',operator:'contains',value:'✓ ✓ ✓'}},
      example.nodes[2],
    ],
    edges: [
      example.edges[0], example.edges[2],
      {from:'agent',out:'next',to:'mark',in:'flow'},
      {from:'mark',out:'next',to:'check',in:'flow'},
      {from:'check',out:'no',to:'mark',in:'flow'},
      {from:'check',out:'yes',to:'end',in:'flow'},
    ],
    layout: {start:{x:0,y:96},agent:{x:235,y:72},model:{x:190,y:295},mark:{x:535,y:96},check:{x:820,y:84},end:{x:1130,y:75}},
  }
  function loadStateExample() {
    const example = structuredClone(cycleExample)
    example.name = 'state-demo'
    example.state_fields = [
      {name:'passes',type:'int',reducer:'add'},
      {name:'history',type:'list[str]',reducer:'add'},
      {name:'done',type:'bool',reducer:'replace'},
    ]
    example.state_access = {
      agent:{reads:['question'],writes:[]},
      mark:{reads:['text'],writes:['passes','history']},
      check:{reads:['passes'],writes:['done']},
    }
    const condition = example.nodes.find(n=>n.id==='check')
    condition.label='Третий шаг?'
    condition.config={field:'text',operator:'equals',value:'3'}
    sync?.disconnect()
    snapshot()
    apply(example,'mark','access')
    sync?.connect()
    notify('В Lab проследите за passes. На третьем проходе условие запишет True в done.')
  }
  const forkExample = {
    flow_version: 1, name: 'fork-demo',
    nodes: [
      example.nodes[0],
      {id:'fork',kind:'fork',label:'Разветвление',config:{branches:['a','b']}},
      {id:'prompt_a',kind:'prompt',label:'Для клиента',config:{template:'Краткий ответ на вопрос «{question}»'}},
      {id:'agent_a',kind:'agent',label:'Консультант',config:{instructions:'Дай клиенту краткий ответ. Если фактов не хватает, попроси уточнение.',max_rounds:1}},
      {id:'prompt_b',kind:'prompt',label:'Для оператора',config:{template:'Что нужно уточнить по вопросу «{question}»?'}},
      {id:'agent_b',kind:'agent',label:'Аналитик',config:{instructions:'Перечисли факты, которые оператору нужно проверить для ответа на вопрос.',max_rounds:1}},
      {id:'join',kind:'join',label:'Объединение',config:{merge:'join'}},
      example.nodes[2], example.nodes[3],
    ],
    edges: [
      {from:'start',out:'next',to:'fork',in:'flow'},
      ...['a','b'].flatMap(branch => [
        {from:'fork',out:branch,to:'prompt_'+branch,in:'flow'},
        {from:'prompt_'+branch,out:'next',to:'agent_'+branch,in:'flow'},
        {from:'agent_'+branch,out:'next',to:'join',in:'flow'},
        {from:'model',out:'model',to:'agent_'+branch,in:'model'},
      ]),
      {from:'join',out:'next',to:'end',in:'flow'},
    ],
    layout: {
      start:{x:0,y:168},fork:{x:228,y:154},prompt_a:{x:544,y:24},prompt_b:{x:544,y:312},
      agent_a:{x:826,y:0},agent_b:{x:826,y:288},model:{x:826,y:166},join:{x:1130,y:168},end:{x:1414,y:168},
    },
  }
  const nestedExample = {
    flow_version: 1, name: 'nested-demo', max_iterations: 5,
    nodes: [
      example.nodes[0],
      {id:'fork',kind:'fork',label:'Два задания',config:{branches:['a','b']}},
      {id:'inner_fork',kind:'fork',label:'Проверки',config:{branches:['x','y']}},
      {id:'mark',kind:'prompt',label:'Добавить ✓',config:{template:'{text} ✓'}},
      {id:'check',kind:'condition',label:'Две метки?',config:{field:'text',operator:'contains',value:'✓ ✓'}},
      {id:'agent_y',kind:'agent',label:'Аналитик',config:{instructions:'Какие данные нужны для ответа? Дай краткий список.',max_rounds:1}},
      {id:'inner_join',kind:'join',label:'Проверки готовы',config:{merge:'join'}},
      {id:'agent_b',kind:'agent',label:'Консультант',config:{instructions:'Предложи клиенту следующий шаг. Ответь одним предложением.',max_rounds:1}},
      {id:'join',kind:'join',label:'Итог заданий',config:{merge:'join'}},
      example.nodes[2], example.nodes[3],
    ],
    edges: [
      {from:'start',out:'next',to:'fork',in:'flow'},
      {from:'fork',out:'a',to:'inner_fork',in:'flow'},
      {from:'inner_fork',out:'x',to:'mark',in:'flow'},
      {from:'mark',out:'next',to:'check',in:'flow'},
      {from:'check',out:'no',to:'mark',in:'flow'},
      {from:'check',out:'yes',to:'inner_join',in:'flow'},
      {from:'inner_fork',out:'y',to:'agent_y',in:'flow'},
      {from:'agent_y',out:'next',to:'inner_join',in:'flow'},
      {from:'inner_join',out:'next',to:'join',in:'flow'},
      {from:'fork',out:'b',to:'agent_b',in:'flow'},
      {from:'agent_b',out:'next',to:'join',in:'flow'},
      {from:'join',out:'next',to:'end',in:'flow'},
      {from:'model',out:'model',to:'agent_y',in:'model'},
      {from:'model',out:'model',to:'agent_b',in:'model'},
    ],
    layout: {
      start:{x:0,y:377},fork:{x:228,y:363},inner_fork:{x:540,y:156},
      mark:{x:868,y:27},check:{x:1124,y:15},agent_y:{x:980,y:289},
      inner_join:{x:1460,y:170},agent_b:{x:980,y:585},model:{x:980,y:459},
      join:{x:1748,y:377},end:{x:2036,y:377},
    },
  }
  const approvalExample = {
    flow_version: 1, name: 'review-demo',
    nodes: [
      ...nestedExample.nodes.filter(n=>!['mark','check'].includes(n.id)),
      {id:'prompt_x',kind:'prompt',label:'Текст запроса',config:{template:'Запрос клиента «{question}»'}},
      {id:'approval_x',kind:'approval',label:'Проверить запрос',config:{prompt:'Принять формулировку запроса?'}},
      {id:'reject_x',kind:'prompt',label:'Уточнить запрос',config:{template:'Запрос отклонён. Уточните формулировку.'}},
      {id:'approval_b',kind:'approval',label:'Проверить ответ',config:{prompt:'Отправить ответ клиенту?'}},
      {id:'reject_b',kind:'prompt',label:'Исправить ответ',config:{template:'Ответ отклонён. Подготовьте новый вариант.'}},
    ],
    edges: [
      {from:'start',out:'next',to:'fork',in:'flow'},
      {from:'fork',out:'a',to:'inner_fork',in:'flow'},
      {from:'inner_fork',out:'x',to:'prompt_x',in:'flow'},
      {from:'inner_fork',out:'y',to:'agent_y',in:'flow'},
      {from:'agent_y',out:'next',to:'inner_join',in:'flow'},
      {from:'inner_join',out:'next',to:'join',in:'flow'},
      {from:'fork',out:'b',to:'agent_b',in:'flow'},
      {from:'approval_b',out:'revise',to:'agent_b',in:'flow'},
      ...['x','b'].flatMap(name=>{
        const approval='approval_'+name,reject='reject_'+name
        const join=name==='x'?'inner_join':'join'
        return [
          {from:name==='x'?'prompt_x':'agent_b',out:'next',to:approval,in:'flow'},
          {from:approval,out:'approve',to:join,in:'flow'},
          {from:approval,out:'reject',to:reject,in:'flow'},
          {from:reject,out:'next',to:join,in:'flow'},
        ]
      }),
      {from:'join',out:'next',to:'end',in:'flow'},
      {from:'model',out:'model',to:'agent_y',in:'model'},
      {from:'model',out:'model',to:'agent_b',in:'model'},
    ],
    layout: {
      start:{x:0,y:533},fork:{x:228,y:519},inner_fork:{x:540,y:227},
      prompt_x:{x:850,y:37},approval_x:{x:1124,y:25},reject_x:{x:1450,y:247},
      agent_y:{x:840,y:425},inner_join:{x:1855,y:307},model:{x:840,y:595},
      agent_b:{x:840,y:721},approval_b:{x:1124,y:733},reject_b:{x:1450,y:924},
      join:{x:2140,y:533},end:{x:2428,y:533},
    },
  }
  // Keep unfinished drafts scoped to this workbench and chat.
  const drafts = mountFlow.drafts ??= new Map()
  const scope = JSON.stringify([cwd,sessionId])
  const draft = lesson ? null : drafts.get(scope)
  let flow = structuredClone(lesson?.example ?? draft?.flow ?? example)
  // Classroom examples never attach to an existing project of the same name.
  if (lesson) flow.name += '-' + crypto.randomUUID().slice(0,8)
  const firstStep = doc => doc.nodes.find(n=>agentKind(n.kind)||pythonKinds.includes(n.kind))?.id
  let selected = null, mode='canvas',pending=null,gesture=null,edgeIndex=-1
  let z=1,tx=0,ty=0,noteTimer,undo=[],redo=[],trace=null,issues=[]
  const readableScale = .68
  let manualViewport = false
  let following = false, cameraFrame, replaySpeed = 1
  let replayTimer = null
  let branchDraft = null
  const comparisons = new Map()
  const branchColors = {
    common: ['Общий путь','#4859ba','#edf0ff'],
    original: ['Только оригинал','#b45309','#fff3dc'],
    branch: ['Только ветка','#04785f','#e1f8f0'],
  }
  let cyclic = new Set()
  const limit = () => flow.max_iterations ?? 10
  let live=null,plan=null,created=null,busy=false,failure='',threads=[],pythonReady
  let parentRun = null
  // Local drafts are isolated by run, request and revision. Never persist
  // unsent feedback in the diagram, code or provider settings.
  const reviewDrafts = new Map()
  let deep = freshDeep(), streamController = null, activeCalls = new Set(), labEvents = []
  let project = null, canvasOnly = false, trustedRevision = null, labStopped = false
  if (draft?.interrupted) {
    canvasOnly = draft.canvasOnly
    deep.thread = draft.interrupted
    deep.source = draft.revision
    deep.uncertain = deep.stopped = true
  }
  let sources, currentFile
  let labQuestion=lesson?.question ?? 'Какие часы работы магазина?',labID='',index=0
  if(lesson) deep.question=lesson.question
  const view=$('#viewport'),panel=$('#panel'),world=$('#world')
  const node=id=>flow.nodes.find(n=>n.id===id)
  const resource=k=>k==='model'||k==='tool'
  const executable=n=>n && !resource(n.kind) && n.kind!=='start' && n.kind!=='end'
  const nodeAccess=id=>Object.hasOwn(flow.state_access ?? {},id) ? flow.state_access[id] : null
  let stateAnalysis = {}
  const analysisFor = n => {
    const data = stateAnalysis[n.id]
    return data?.function && data.function === (n.config.action ?? n.config.router) ? data : null
  }
  function setAccess(id, value) {
    if(value) (flow.state_access ??= {})[id]=value
    else if(flow.state_access) {
      delete flow.state_access[id]
      if (!Object.keys(flow.state_access).length) delete flow.state_access
    }
  }
  function openAccess(n) {
    if (busy || !executable(n)) return
    revealInspector()
    selected=n.id
    pending=gesture=null
    mode='access'
    render()
    reveal()
  }
  function accessPanel(n) {
    const auto = pythonKinds.includes(n.kind) && (nodeAccess(n.id)?.inferred || !nodeAccess(n.id))
    stateAccessEditor({
      el, btn, panel, node:n, flow, renderSource, analysis:analysisFor(n), linked:pythonEnabled,
      cancel:inspector,
      openState:()=>{ mode='state'; inspector() },
      openCode:standalone ? null : ()=>projectCode('auto','agent/graph.py',
        auto ? n.config.action ?? n.config.router : 'STATE_ACCESS', auto ? n.id : undefined),
      commit(value) {
        snapshot()
        setAccess(n.id,value)
        render()
        notify(auto ? 'Изменения внесены в схему. Проверьте синхронизацию с функцией.' :
          value ? 'Поля State сохранены на схеме.' : 'Восстановлены настройки блока по умолчанию.')
      },
    })
    const step = trace?.updates.get(n.id)
    if (step) showDelta(panel, step)
  }
  const size=n=>namedOutputs(n)?[defs[n.kind][1],62+26*n.config.branches.length]:defs[n.kind].slice(1,3)
  let modifiedFiles = [], extraState = []
  const stateEditor = createStateEditor({
    el, btn, details, panel, renderSource, read: () => flow.state_fields ?? [], extras: () => extraState,
    openCode: standalone ? null : () => projectCode('auto', 'agent/state.py'),
    example:standalone ? null : loadStateExample,
    current:()=>executable(node(selected)) ? node(selected) : null,
    openNode:openAccess,
    users:name=>flow.nodes.filter(n=>nodeAccess(n.id)?.reads.includes(name)||nodeAccess(n.id)?.writes.includes(name)),
    commit(fields) {
      snapshot()
      // The schema editor modifies one row at a time. Rename its references
      // in the same revision, keeping the order of the model's inputs.
      const old = flow.state_fields ?? []
      if (old.length === fields.length) {
        const row = old.findIndex((f,i)=>f.name!==fields[i].name)
        if (row!==-1) for (const access of Object.values(flow.state_access ?? {})) {
          for (const key of ['reads','writes']) access[key] = access[key].map(name=>name===old[row].name ? fields[row].name : name)
        }
      }
      if (fields.length) flow.state_fields = fields
      else delete flow.state_fields
      render()
    },
  })
  let debugging = !!draft?.debug
  let debugProvider = debugging ? 'deepseek' : 'run'
  const debug = standalone ? null : createFlowDebugger({
    el, btn, details, node, nodes: () => flow.nodes, fields: () => flow.state_fields ?? [], panel, render, trusted: () => !needsTrust(),
    focus(id) {
      selected = id
      if (debugResult()?.status === 'paused') debug.choose(id, debugResult())
      drawNodes()
      reveal()
    },
    switchProvider(paid) {
      debug.clear()
      if (paid) openDeep()
      else openRun()
    },
    submit: debugCommand,
  })
  const debugResult = () => mode === 'run' ? live : mode === 'deepseek' ? deep.result : null
  const sync = standalone ? null : createFlowSync({
    signal, request, read: () => flow, valid: () => !issues.length,
    idle: () => !busy && !stateEditor.editing && !panel.querySelector('.state-access-editor[data-dirty]') &&
      !gesture && !pending && !!view.clientWidth && !document.hidden &&
      !$('#projectCode') && $('#name').value === flow.name,
    replace: replaceFromCode, show: syncStatus,
  })
  function notify(msg){
   clearTimeout(noteTimer)
   const box=$('#feedback');box.classList.toggle('note',!!msg)
   box.textContent=msg
   if(msg)noteTimer=setTimeout(()=>notify(''),3600)
  }
  function ports(n){
   const [w,h]=size(n),k=n.kind,items=[]
   function add(dir,name,x,y){items.push({id:n.id,dir,name,x,y,type:resource(name)?name:'flow'})}
   if(resource(k)){add('out',k,w/2,0);return items}
   if(k!=='start')add('in','flow',0,h/2)
   if(namedOutputs(n)){
    n.config.branches.forEach((name,i)=>add('out',name,w,70+26*i))
   }else if(k==='condition'||k==='approval'){
    if(k==='approval'){
     add('out','approve',w,21)
     add('out','reject',w,h/2)
     add('out','revise',w,h-21)
    }else{
     add('out','yes',w,31)
     add('out','no',w,h-31)
    }
   }else if(k!=='end')add('out','next',w,h/2)
   if(agentKind(k)){add('in','model',w*.25,h);add('in','tool',w*.75,h)}
   return items
  }
  function links(id,port){return flow.edges.filter(e=>e.to===id&&e.in===port).map(e=>node(e.from))}
  function description(n){
   const c=n.config
   switch(n.kind){
    case 'start':return 'Вопрос'
    case 'end':return 'Результат'
    case 'loop':return 'Повторы · до '+c.iterations
    case 'parallel':return '2 ветки · '+c.merge
    case 'fork':return 'Параллельно · '+c.branches.length
    case 'join':return joinChoices[c.merge]
    case 'subgraph':return 'Автор → редактор'
    case 'agent':return 'LangChain · лимит '+c.max_rounds
    case 'model':return streamController && mode === 'run' ? 'Lab · тестовая модель' : c.provider==='fake'?'Локальная · fake':c.model
    case 'tool':return c.name==='lookup'?'Поиск · lookup':'calculator'
    case 'condition':return (nodeAccess(n.id)?.reads.join(' + ')||c.field)+' '+(c.operator==='equals'?'=':'∋')+' '+c.value
    case 'python':return c.action
    case 'router':return c.router
    case 'prompt':return c.template
    case 'approval':return 'Решение человека'
   }
  }
  const validName = name => typeof name === 'string' && name.length <= 64 && /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)
  const validModel = name => /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(name)
  const reserved = new Set(('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield').split(' '))
  const validFunction = name => typeof name === 'string' && name.length <= 128 &&
    (name === 'lambda' || (!['step','graph','configure','build_graph','START','END','StateGraph','State','Request','TEMPLATE','MAX_TEXT','MAX_ITERATIONS','STATE_ACCESS','_state_input','_state_output','_state_access','_message_update','_builtin_route','_step','_route','_parallel_groups','_nested_groups','_branch_approval','_branch_gate','_apply_review','_merge_updates','_split','_join','_branch_fields','_join_fields','_INTERNAL','_bind','_Bindings','_python_step','_asyncio','_inspect','_partial','_execute','_limits','_preview'].includes(name.split('.')[0]) &&
      name.split('.').every(part=>/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(part) && !reserved.has(part))))
  const validBranches = names => Array.isArray(names) && names.length > 0 && names.length <= 8 &&
    new Set(names).size === names.length && names.every(name=>typeof name === 'string' &&
      /^[a-z][a-z0-9_-]{0,63}$/.test(name) && !resource(name))
  const validForkBranches = names => validBranches(names) && names.length >= 2 &&
    !names.some(name => name === 'next' || name === 'exhausted')
  function validDraft(f){
   const exact=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).sort().join('|')===[...keys].sort().join('|')&&keys.every(k=>Object.hasOwn(obj,k))
   const str=(s,max=2000)=>typeof s==='string'&&s.trim()&&!s.includes('\0')&&[...s].length<=max
   const keys=['name','flow_version','nodes','edges','layout']
   if(f && Object.hasOwn(f,'state_access'))keys.push('state_access')
   if(f && Object.hasOwn(f,'state_fields')){
    if(!validStateFields(f.state_fields))return false
    keys.push('state_fields')
   }
   if(f && Object.hasOwn(f,'max_iterations')){
    if(!Number.isInteger(f.max_iterations)||f.max_iterations<1||f.max_iterations>50)return false
    keys.push('max_iterations')
   }
   if(!exact(f,keys)||f.flow_version!==1||!validName(f.name))return false
   if(!Array.isArray(f.nodes)||f.nodes.length>100||!Array.isArray(f.edges)||f.edges.length>200||!exact(f.layout,f.nodes.map(n=>n.id)))return false
   const ids=new Map()
   for(const n of f.nodes){
    if(!exact(n,['id','kind','label','config'])||!str(n.id,64)||!/^[a-z][a-z0-9_-]*$/.test(n.id)||ids.has(n.id)||!str(n.label,80)||typeof n.kind!=='string'||!Object.hasOwn(defs,n.kind))return false
    ids.set(n.id,n)
    const c=n.config,p=f.layout[n.id]
    if(!exact(p,['x','y'])||!Object.values(p).every(v=>Number.isFinite(v)&&Math.abs(v)<=100000))return false
    if(!exact(c,Object.keys(defs[n.kind][3])))return false
    for(const [key,val] of Object.entries(c)){
     if(key==='branches'){if(!(n.kind==='fork'?validForkBranches(val):validBranches(val)))return false;continue}
     if(key==='router'||key==='action'){if(!validFunction(val))return false;continue}
     if(key==='max_rounds'){if(!Number.isInteger(val)||val<1||val>10)return false;continue}
     if(key==='iterations'){if(!Number.isInteger(val)||val<1||val>5)return false;continue}
     if(!str(val,key==='value'?512:key==='until'?128:2000))return false
     if(key==='merge'&&!Object.hasOwn(merges,val))return false
     const choices={provider:['fake','deepseek','openai','chat'],name:['lookup','calculator'],field:['question','text'],operator:['contains','equals']}
     if(choices[key]&&!choices[key].includes(val))return false
     if(key==='model'&&!validModel(val))return false
    }
   }
   return validStateAccess(f) && f.edges.every(e=>exact(e,['from','out','to','in'])&&ids.has(e.from)&&ids.has(e.to)&&
    e.in===(resource(e.out)?e.out:'flow')&&ports(ids.get(e.from)).some(p=>p.dir==='out'&&p.name===e.out)&&ports(ids.get(e.to)).some(p=>p.dir==='in'&&p.name===e.in))
  }
  // A node has one owning branch, even when it is revisited via a loop.
  // A fork pushes a path. Its join pops it before the outgoing transition.
  const parallelGroups = new Map(), branchOf = new Map()
  function collectGroups(bad,routes){
   parallelGroups.clear()
   branchOf.clear()
   const owners=new Map(), joins=new Map(), actions=new Set()
   const pending=flow.nodes.filter(n=>n.kind==='start').map(n=>({block:n,path:null}))
   for(const entry of pending){
    const {block,via}=entry
    let {path}=entry
    if(block.kind==='join'){
     if(!path || via===path.fork){
      bad(block,'Перед объединением каждой ветке нужен хотя бы один шаг.')
      continue
     }
     const group=parallelGroups.get(path.fork.id)
     if((group.join && group.join!==block)||(joins.has(block.id)&&joins.get(block.id)!==group)){
      bad(block,'Ветки должны завершиться в своём общем объединении. Сначала объедините вложенные ветки.')
      continue
     }
     path.tails.add(via)
     group.join=block
     joins.set(block.id, group)
     path=group.parent
    }
    if(owners.has(block.id)){
     if(owners.get(block.id)!==path)bad(block,'Переход пересекает границу параллельной ветки. Верните его в ту же ветку или в её объединение.')
     continue
    }
    owners.set(block.id,path)
    if(path){
     if(block.kind==='end'){
      bad(block,'Разместите ответ после объединения всех веток.')
      continue
     }
     branchOf.set(block.id,path)
     path.steps.push(block)
     if(['condition','router','fork','approval'].includes(block.kind))path.dynamic=true
    }
    const outgoing=routes.get(block.id)??[]
    if(block.kind==='fork'){
     const paths=block.config.branches.map(name=>({
      fork:block,name,steps:[],tails:new Set(),dynamic:false,
      names:[...(path?.names??[]),name],
     }))
     parallelGroups.set(block.id,{fork:block,join:null,paths,parent:path})
     for(const child of paths){
      const edge=outgoing.find(e=>e.out===child.name)
      if(edge)pending.push({block:node(edge.to),via:block,path:child})
     }
    }else{
     for(const edge of outgoing)pending.push({block:node(edge.to),via:block,path})
    }
   }
   for(const group of [...parallelGroups.values()].reverse()){
    const {fork,join,paths}=group
    if(!join || paths.some(p=>!p.tails.size)){
     bad(fork,'Из каждой ветки должен быть выход к общему блоку «Объединение».')
     parallelGroups.delete(fork.id)
     continue
    }
    // A group guarantees a step if some lane cannot reach the join
    // without an agent, Python callback, router or a completed child group.
    const guaranteed=paths.some(path=>{
     const queue=new Set([path.steps[0]])
     for(const n of queue){
      if(!n||n===join)return false
      if(agentKind(n.kind)||['python','router'].includes(n.kind)||actions.has(n.id))continue
      if(n.kind==='fork')queue.add(parallelGroups.get(n.id)?.join)
      else for(const e of routes.get(n.id)??[])queue.add(node(e.to))
     }
     return true
    })
    if(guaranteed)actions.add(join.id)
   }
   for(const n of flow.nodes)if(n.kind==='join'&&!joins.has(n.id))bad(n,'Подведите все ветки одного разветвления.')
   return actions
  }
  const revisionEdge = id => flow.edges.find(e=>e.from===id && e.out==='revise')
  function revisionTargets(id){
   // Walk ordinary predecessors only. Two review loops must not qualify
   // each other's otherwise unreachable destinations.
   const seen=new Set([id])
   for(const to of seen)for(const e of flow.edges){
    if(e.to===to && e.in==='flow' && !(e.out==='revise' && node(e.from).kind==='approval'))seen.add(e.from)
   }
   return [...seen].map(node).filter(n=>(agentKind(n.kind)||n.kind==='python') && branchOf.get(n.id)===branchOf.get(id))
  }
  function check(){
   const errors=[],bad=(n,msg,key)=>errors.push({id:n?.id,key,msg:n?(n.label.trim()||defs[n.kind][0])+' · '+msg:msg})
   const all=k=>flow.nodes.filter(n=>n.kind===k)
   if(!validName(flow.name))bad(null,'Укажите имя схемы строчными латинскими буквами, цифрами и дефисами. Начните с буквы.','name')
   for(const n of flow.nodes){
    if(!n.label.trim())bad(n,'Задайте название.','label')
    for(const [key,val] of Object.entries(n.config)){
     if(key==='model'&&!validModel(val))bad(n,'Проверьте ID модели. Пробелы недопустимы.',key)
     else if(typeof val==='string'&&!val.trim())bad(n,'Заполните обязательное поле.',key)
    }
   }
   if(!errors.length&&!validDraft(flow))bad(null,'Проверьте имя схемы, подписи и настройки блоков.')
   if(all('start').length!==1)bad(null,'Нужен один блок «Начало».')
   if(!flow.nodes.some(n=>agentKind(n.kind))&&!usesPython())bad(null,'Добавьте агента или узел Python.')
   if(!all('end').length)bad(null,'Добавьте блок «Ответ».')
   const routes=new Map()
   for(const n of flow.nodes){
    const out=flow.edges.filter(e=>e.from===n.id)
    if(resource(n.kind)){
     if(!out.length)bad(n,'Подключите ресурс к агенту.')
     continue
    }
    routes.set(n.id,out)
    if(n.kind==='router'){
     const parents=links(n.id,'flow')
     if(parents.length!==1||!canRoute(parents[0].kind))bad(n,'Подключите один вход от начала, промпта, узла Python, объединения или агента.')
    }
    if(agentKind(n.kind)){
     if(links(n.id,'model').length!==1)bad(n,'Подключите одну модель.')
     const tools=links(n.id,'tool').map(t=>t.config.name)
     if(new Set(tools).size!==tools.length)bad(n,'Уберите дубли инструментов.')
    }
    if(n.kind==='prompt'&&/[{}]/.test(n.config.template.replace(/\{(question|text)\}/g,'')))bad(n,'Разрешены только {question} и {text}.','template')
    for(const p of ports(n).filter(p=>p.dir==='out')){
     if(n.kind==='approval' && p.name==='revise' && !out.some(e=>e.out==='revise'))continue
     if(out.filter(e=>e.out===p.name).length!==1)bad(n,'У выхода «'+outputTitle(n,p.name)+'» должна быть одна стрелка.')
    }
   }
   const joinedActions=collectGroups(bad,routes)
   for(const n of all('approval')){
    const target=revisionEdge(n.id)?.to
    if(target && !revisionTargets(n.id).some(t=>t.id===target)){
     bad(n,'Для доработки выберите агента или узел Python в той же ветке, от которого есть путь к этому согласованию.')
    }
   }
   const seen=new Set(),done=new Set()
   function walk(n,hasText,hasAgent){
    const key=n.id+':'+hasText+':'+hasAgent
    if(done.has(key))return
    done.add(key);seen.add(n.id)
    if(!hasText&&!nodeAccess(n.id)?.reads.some(name=>name!=='text')&&(n.kind==='approval'||n.config.field==='text'||n.config.template?.includes('{text}')))bad(n,'Поле text ещё не задано на этом пути.')
    if(n.kind==='end'&&!hasAgent)bad(n,'На пути к ответу нет агента или кода Python.')
    const writesText=agentKind(n.kind)||n.kind==='python'
    for(const e of routes.get(n.id)||[])walk(node(e.to),hasText||writesText||['prompt','fork','join'].includes(n.kind),hasAgent||writesText||n.kind==='router'||joinedActions.has(n.id))
   }
   for(const start of all('start'))walk(start,false,false)
   for(const n of flow.nodes)if(!resource(n.kind)&&!seen.has(n.id))bad(n,'Нет пути от начала.')
   // Each reachable branch, including nested loops, must be able to finish.
   const exits = new Set(all('end').map(n => n.id))
   for (const id of exits) {
    for (const edge of flow.edges) if (edge.in === 'flow' && edge.to === id) exits.add(edge.from)
   }
   for (const e of feedbackEdges(flow)) {
    if (!exits.has(e.from)) bad(node(e.from),'Цикл без выхода. Проведите одну из веток к блоку «Ответ».')
   }
   return errors
  }
  function resetRuns(){
   pauseReplay()
   setFollowing(false)
   branchDraft = null
   comparisons.clear()
   debug?.clear()
   reviewDrafts.clear()
   trace=live=parentRun=null
   deep={...freshDeep(),question:deep.question}
   labEvents=[]
   labStopped=false
   threads=[]
   pythonReady=undefined
   labID=''
   index=0
  }
  function invalidate(){
   resetRuns()
   deep.question=''
   project=trustedRevision=plan=created=null
   canvasOnly=false
   failure=''
  }
  function snapshot(visualOnly=false){
   undo.push(structuredClone(flow))
   if(undo.length>60)undo.shift()
   redo=[]
   if(visualOnly)plan=created=null
   else invalidate()
  }
  function apply(next,id=null,nextMode='canvas'){
   stateEditor.reset()
   debug?.reset()
   debugProvider = 'run'
   invalidate();flow=next;selected=id;mode=nextMode;pending=gesture=null
   render();fit()
  }
  function restore(from,to){
   if(!from.length)return
   const name=flow.name
   to.push(flow)
   const next=from.pop()
   const stay=(mode==='state'||mode==='access'&&executable(next.nodes.find(n=>n.id===selected))) && next.name===flow.name
   apply(next,stay?selected:null,stay?mode:'canvas')
   if(flow.name!==name && validName(flow.name))sync?.connect()
  }
  function replaceFromCode(next, derived = false) {
    // Inferred bindings belong to the same undo step as the canvas edit.
    // Refresh only their display, preserving ongoing form edits.
    if (derived) {
      if (!validStateAccess(next)) throw Error()
      if (next.state_access) flow.state_access = next.state_access
      else delete flow.state_access
      drawNodes()
      if (mode === 'state' && !stateEditor.editing) stateEditor.render()
      if (mode === 'access' && !panel.querySelector('[data-dirty]')) inspector()
      if (mode === 'props' && executable(node(selected))) {
        panel.querySelector('.access-link')?.replaceWith(accessLink(node(selected)))
      }
      return
    }
    if (!validDraft(next)) throw Error()
    const id = next.nodes.some(n => n.id === selected) ? selected : firstStep(next)
    snapshot()
    const stay = mode === 'canvas' || mode === 'state' || mode === 'access' && id === selected && executable(next.nodes.find(n=>n.id===id))
    apply(next, id, stay ? mode : 'props')
    notify('Схема обновлена из кода проекта.')
  }

  function syncStatus(state) {
    const bar = $('#syncBar')
    const analysis = state?.analysis ?? {}
    const changed = pythonEnabled !== !!state?.python || JSON.stringify(analysis[selected]) !== JSON.stringify(stateAnalysis[selected])
    stateAnalysis = analysis
    pythonEnabled = !!state?.python
    $('#pythonBlocks').hidden = !pythonEnabled
    if (changed && mode === 'access' && !panel.querySelector('[data-dirty]')) inspector()
    const extra = state?.extra ?? []
    if (JSON.stringify(extra) !== JSON.stringify(extraState)) {
      extraState = extra
      if (mode === 'state' && !stateEditor.editing) stateEditor.render()
    }
    const files = state?.files ?? []
    if (JSON.stringify(files) !== JSON.stringify(modifiedFiles)) {
      modifiedFiles = files
      drawNodes()
    }
    bar.hidden = !state
    bar.replaceChildren()
    if (!state) return
    const { error, conflict, paused, pending, draft, graph } = state
    bar.classList.toggle('warn', !!(error || conflict || paused))
    const message = error || (conflict ? 'Схема и файлы проекта различаются' :
      paused ? 'Черновик · исправьте схему для синхронизации' :
      pending || draft ? 'Сохраняю схему…' : 'Схема и код синхронизированы')
    bar.append(el('strong', '', message))
    if (error && state.refused && !conflict && draft) {
      bar.append(btn('Вернуть сохранённую схему', () => sync.resolve('disk')))
    } else if (conflict || error) {
      const choose = el('select')
      choose.setAttribute('aria-label', 'Источник для синхронизации')
      choose.add(new Option('Выберите источник…', ''))
      if (!issues.length) choose.add(new Option('Текущая схема', 'canvas'))
      for (const file of ['source.flow.json','agent.json','agent/state.py',...(graph || pythonEnabled ? ['agent/graph.py'] : [])]) choose.add(new Option(file, file))
      const resolve = btn('Применить', () => {
        if (busy || !choose.value) return
        if (resolve.dataset.confirm) return sync.resolve(choose.value)
        resolve.dataset.confirm = 'true'
        resolve.textContent = 'Обновить схему и файлы'
      })
      choose.onchange = () => {
        resolve.disabled = !choose.value
        delete resolve.dataset.confirm
        resolve.textContent = 'Применить'
      }
      choose.disabled = pending
      resolve.disabled = true
      bar.append(choose, resolve)
      if (error && !conflict) bar.append(btn('Проверить заново', () => sync.connect()))
    } else if (paused) {
      bar.append(btn('Вернуть сохранённую схему', () => sync.resolve('disk')))
    } else {
      bar.append(el('small', '', 'agent.json · source.flow.json · state.py' + (graph || pythonEnabled ? ' · graph.py' : '')))
    }
  }

  function codeFile(n) {
    const related = {
      start: ['graph','runtime','state','__init__'], end: ['graph'], model: ['model','adapters'],
      approval:['graph','runtime'], python: ['graph'], router: ['graph'], fork: ['graph'], join: ['graph'],
      tool: ['tools'], loop: ['groups','nodes'], parallel: ['groups','nodes'], subgraph: ['groups','nodes'],
    }
    return (related[n.kind] ?? ['nodes']).map(name => 'agent/' + name + '.py').find(path => modifiedFiles.includes(path))
  }
  function clamp(v){return Math.max(-100000,Math.min(100000,Math.round(v)))}
  function freeId(prefix){
   let id=prefix,i=2
   while(node(id))id=prefix+'_'+i++
   return id
  }
  function makeRoom(edge,right){
   const boundary=flow.layout[edge.to].x,gap=right-boundary
   if(gap<=0)return
   const shift=new Set(flow.nodes.filter(n=>n.id!==edge.from&&flow.layout[n.id].x>=boundary).map(n=>n.id))
   // Keep resources next to their consumers when the entire group moves.
   for(const n of flow.nodes.filter(n=>resource(n.kind))){
    const outputs=flow.edges.filter(e=>e.from===n.id)
    if(outputs.length&&outputs.every(e=>shift.has(e.to)))shift.add(n.id)
   }
   for(const id of shift)flow.layout[id].x=clamp(flow.layout[id].x+gap)
  }
  function freeY(y,lower,bands){
   bands.sort((a,b)=>lower?a[0]-b[0]:b[1]-a[1])
   for(const [top,bottom] of bands)if(y>top&&y<bottom)y=lower?bottom:top
   return y
  }
  // Insert the complete group in one undo step. There is no transient
  // unpaired fork or join for project synchronization to publish.
  function insertFork(edge){
   if(flow.nodes.length+4>100||flow.edges.length+5>200)return notify('Для разветвления нужны ещё 4 блока и 5 связей.')
   snapshot()
   const fork=freeId('fork'),join=freeId('join')
   const a=flow.layout[edge.from],b=flow.layout[edge.to]
   const [w,h]=size(node(edge.from)),x=a.x+w+78
   const route=feedbackRoutes().get(edge)
   // A group inserted right after a split belongs on that output's row,
   // not in the middle of the other branches.
   let y=node(edge.from).kind==='fork'?b.y+size(node(edge.to))[1]/2:a.y+h/2
   if(route||b.x<a.x){
    const side=route?.side??1
    const heights=flow.nodes.map(n=>flow.layout[n.id].y+(side>0?size(n)[1]:0))
    y=side>0?Math.max(...heights)+210:Math.min(...heights)-210
   }else makeRoom(edge,x+880)
   function place(id,kind,dx,dy,label=defs[kind][0],config=structuredClone(defs[kind][3])){
    flow.nodes.push({id,kind,label,config})
    flow.layout[id]={x:clamp(x+dx),y:clamp(y+dy-defs[kind][2]/2)}
   }
   place(fork,'fork',0,0)
   place(join,'join',578,0)
   const links=[{...edge,to:fork},{from:join,out:'next',to:edge.to,in:'flow'}]
   for(const [name,dy] of [['a',-96],['b',96]]){
    const id=freeId('prompt_'+name)
    place(id,'prompt',306,dy,'Ветка '+name,{template:'Ветка '+name+' · {text}'})
    links.push({from:fork,out:name,to:id,in:'flow'},{from:id,out:'next',to:join,in:'flow'})
   }
   flow.edges.splice(flow.edges.indexOf(edge),1,...links)
   selected=fork;mode='props';pending=null
   render();fit()
   notify('Обе ветки запустятся вместе. Нажмите + на стрелке, чтобы добавить шаг.')
  }
  function add(kind,pos,through){
   if(pythonKinds.includes(kind)&&!pythonEnabled)return
   if(through&&kind==='fork')return insertFork(through)
   if(flow.nodes.length>=100){notify('Не больше 100 блоков');return}
   if(kind==='start'&&flow.nodes.some(n=>n.kind==='start')){notify('Начало уже есть на схеме');return}
   if(through&&flow.edges.length>=200){notify('Достигнут предел связей');return}
   snapshot()
   let id=pythonKinds.includes(kind)?kind+'_1':kind,i=2
   while(node(id))id=kind+'_'+i++
   const [label,w,h,defaults]=defs[kind],n={id,kind,label,config:structuredClone(defaults)}
   if(kind==='python')n.config.action=id
   if(kind==='router')n.config.router=id
   let x,y
   if(through){
    const a=flow.layout[through.from]
    x=a.x+size(node(through.from))[0]+90
    const route=feedbackRoutes().get(through)
    if(route){
     // Keep the existing layout intact when splitting the return path.
     y=route.side>0?route.y+14:route.y-h-14
     for(const other of flow.nodes){
      const p=flow.layout[other.id],[ow,oh]=size(other)
      if(p.x<x+w+32&&p.x+ow>x-32)y=route.side>0?Math.max(y,p.y+oh+68):Math.min(y,p.y-h-68)
     }
    }else{
     // New steps on a fork's outgoing wire keep their branch's lane.
     const anchor=node(through.from).kind==='fork'?through.to:through.from
     y=flow.layout[anchor].y+size(node(anchor))[1]/2-h/2
     makeRoom(through,x+w+90)
     if(isDecision(node(through.from))){
      // Inserting on both exits must not put the two cards on top of each other.
      const bands=[]
      for(const other of flow.nodes){
       const p=flow.layout[other.id],[ow,oh]=size(other)
       if(p.x<x+w+24&&p.x+ow>x-24)bands.push([p.y-48-h,p.y+oh+48])
      }
      y=freeY(y,['reject','no'].includes(through.out),bands)
     }
    }
    const out=ports(n).find(p=>p.dir==='out').name
    flow.edges.splice(flow.edges.indexOf(through),1,{...through,to:id},{from:id,out,to:through.to,in:'flow'})
   }else if(pos){x=pos.x-w/2;y=pos.y-h/2}
   else{
    const c=point(view.getBoundingClientRect().left+view.clientWidth/2,view.getBoundingClientRect().top+view.clientHeight/2)
    const place=example.layout[agentKind(kind)?'agent':kind]
    x=place?.x??(c.x-w/2);y=place?.y??(c.y-h/2)
    const occupied=()=>flow.nodes.some(a=>{
     const p=flow.layout[a.id],[aw,ah]=size(a)
     return x<p.x+aw+32&&x+w+32>p.x&&y<p.y+ah+30&&y+h+30>p.y
    })
    if(occupied()){
     const right=Math.max(...flow.nodes.map(a=>flow.layout[a.id].x+size(a)[0]))
     x=right+90;y=resource(kind)?397:215-h/2
    }
   }
   flow.nodes.push(n);flow.layout[id]={x:clamp(x),y:clamp(y)}
   setPalette(false)
   selected=id;mode='props';pending=null;render()
   if(!pos)fit()
   if(through&&['condition','approval'].includes(kind))notify('Подключите выход «Нет» к следующему шагу.')
   if(through&&kind==='router')notify('Подключите ветку «no» к следующему шагу.')
  }
  function remove(){
   if(!node(selected))return
   debug?.forget(selected)
   snapshot()
   flow.nodes=flow.nodes.filter(n=>n.id!==selected)
   setAccess(selected,null)
   flow.edges=flow.edges.filter(e=>e.to!==selected&&e.from!==selected)
   delete flow.layout[selected]
   selected=pending=null;mode='canvas';render()
  }
  function cut(e){snapshot();flow.edges=flow.edges.filter(item=>item!==e);mode='props';pending=null;render()}
  function point(x,y){const r=view.getBoundingClientRect();return {x:(x-r.left-tx)/z,y:(y-r.top-ty)/z}}
  function transform(){
   world.style.transform='translate('+tx+'px,'+ty+'px) scale('+z+')'
   // Keep the labels of conditions and outputs at 12 screen pixels or more.
   world.style.setProperty('--label-size', Math.max(12,12.05/Math.max(z,readableScale))+'px')
   world.toggleAttribute('data-compact',z<.87)
   world.toggleAttribute('data-overview',z<readableScale)
   $('#scale').textContent=(z<.01?'<1':Math.round(z*100))+'%'
   const spacing=Math.max(14,20*z)
   view.style.backgroundSize=spacing+'px '+spacing+'px'
   view.style.backgroundPosition=tx+'px '+ty+'px'
  }
  function focusNode() {
    if (streamController && activeCalls.size) {
      const call = node(activeCalls.values().next().value)
      if (call) return call
    }
    const replay = trace?.replay
    return node(selected) ?? node(replay?.steps[replay.position]?.id) ?? node(firstStep(flow)) ?? flow.nodes[0]
  }
  function bounds(cards, returns=[]) {
   const left=Math.min(...cards.map(n=>flow.layout[n.id].x),...returns.map(r=>r.left))
   const top=Math.min(...cards.map(n=>flow.layout[n.id].y),...returns.map(r=>r.y-16))
   const width=Math.max(...cards.map(n=>flow.layout[n.id].x+size(n)[0]),...returns.map(r=>r.right))-left
   const height=Math.max(...cards.map(n=>flow.layout[n.id].y+size(n)[1]),...returns.map(r=>r.y+16))-top
   return {x:left+width/2,y:top+height/2,width,height}
  }
  function fit(reviewsOnly=false, overview=false){
   if(!view.clientWidth||!view.clientHeight)return
   stopCamera()
   if(overview)setFollowing(false)
   manualViewport = overview
   world.removeAttribute('data-focused')
   if(!flow.nodes.length){tx=ty=0;z=1;transform();return}
   const focus=reviewsOnly===true && trace?.reviews.size
   const cards=focus ? flow.nodes.filter(n=>trace.reviews.has(n.id)) : flow.nodes
   const frame=bounds(cards,focus ? [] : [...feedbackRoutes().values()])
   const reserved = view.clientHeight<330 ? 102 : 128
   z=Math.min(1.13,(view.clientWidth-54)/frame.width,Math.max(1,view.clientHeight-reserved)/frame.height)
   // Fitting a large graph is a deliberate overview action. Automatically
   // prefer a readable neighbourhood and let the user pan or fit the rest.
   if (!overview && z < readableScale) {
     const n = focus && !trace.reviews.has(selected) ? cards[0] : focusNode()
     world.setAttribute('data-focused','')
     return focusAround(n)
   }
   z=Math.max(.0001,z)
   centerOn(frame)
  }
  function zoom(v,cx=view.clientWidth/2,cy=view.clientHeight/2){
   setFollowing(false)
   manualViewport = true
   const to=Math.max(Math.min(.08,z),Math.min(v,2.1));tx=cx+(tx-cx)*to/z;ty=cy+(ty-cy)*to/z;z=to;transform()
  }
  function focusAround(n) {
    // Include both ends of a transition when they still fit at reading size.
    const adjacent = new Set([n.id])
    for (const e of flow.edges) {
      if (e.from === n.id) adjacent.add(e.to)
      if (e.in === 'flow' && e.to === n.id) adjacent.add(e.from)
    }
    const frame = bounds(flow.nodes.filter(card => adjacent.has(card.id)))
    z = Math.min(1,(view.clientWidth-36)/frame.width,(view.clientHeight-116)/frame.height)
    if (z >= readableScale) return centerOn(frame)
    const [w,h] = size(n)
    z = Math.max(readableScale,Math.min(1,(view.clientWidth-74)/w,(view.clientHeight-100)/h))
    centerOn(bounds([n]))
  }
  function centerOn({x,y}) {
    // Focusing an off-screen card from the keyboard can scroll overflow:hidden.
    // Pan and hit testing use the world transform as their only translation.
    view.scrollLeft = view.scrollTop = 0
    tx = view.clientWidth/2 - x*z
    ty = view.clientHeight/2 - y*z
    transform()
  }
  function reveal(scale, keepZoom = false) {
    stopCamera()
    if (scale) setFollowing(false)
    const n = focusNode()
    if (!n) return zoom(scale ?? z)
    const p = flow.layout[n.id]
    const [w,h] = size(n)
    const x = tx + p.x*z, y = ty + p.y*z
    if (!scale && (keepZoom || z >= readableScale) && x >= 18 && y >= 55 && x + w*z < view.clientWidth - 18 && y + h*z < view.clientHeight - 55) return
    if (!keepZoom) {
      manualViewport = !!scale
      if (!scale && z < readableScale) return fit()
      z = scale ?? z
    }
    if (!manualViewport && world.hasAttribute('data-focused')) return focusAround(n)
    centerOn(bounds([n]))
  }
  function stopCamera() {
    if (cameraFrame !== undefined) cancelAnimationFrame(cameraFrame)
    cameraFrame = undefined
  }
  function setFollowing(on) {
    if (following === on) return
    following = on
    manualViewport = !on
    const button = $('#autoFollow')
    button.setAttribute('aria-pressed', String(on))
    button.title = on ? 'Выключить автоследование' : 'Следить за активным блоком'
    if (on) followStep()
    else stopCamera()
  }
  function followStep(instant = false) {
    if (!following || gesture || !view.clientWidth || !view.clientHeight) return
    const replay = trace?.replay
    const card = streamController ? focusNode() : replay && !$('#playback').hidden && node(replay.steps[replay.position].id)
    if (!card) return
    // Frame the actual transition, including resource calls and parallel lanes.
    // Keep the active block readable when a return spans the entire graph.
    const adjacent = new Set([card])
    for (const edge of [trace.currentEdge, ...trace.activeEdges, trace.arrivals.get(card.id)]) {
      if (edge?.from === card.id) adjacent.add(node(edge.to))
      if (edge?.to === card.id) adjacent.add(node(edge.from))
    }
    const scale = box => Math.min(1.05, (view.clientWidth - 44) / box.width, (view.clientHeight - 130) / box.height)
    let box = bounds([...adjacent])
    if (scale(box) < readableScale) box = bounds([card])
    const to = Math.max(.1, scale(box))
    const x = view.clientWidth/2 - box.x*to, y = view.clientHeight/2 - box.y*to
    const start = performance.now(), x0 = tx, y0 = ty, z0 = z
    stopCamera()
    view.scrollLeft = view.scrollTop = 0
    const duration = Math.min(400, 300 / replaySpeed)
    function tick(now) {
      const progress = Math.max(0, Math.min(1, (now - start) / duration))
      const t = 1 - (1 - progress) ** 3
      tx = x0 + (x - x0)*t
      ty = y0 + (y - y0)*t
      z = z0 + (to - z0)*t
      transform()
      cameraFrame = progress < 1 ? requestAnimationFrame(tick) : undefined
    }
    if (instant || matchMedia('(prefers-reduced-motion: reduce)').matches) tick(start + duration)
    else cameraFrame = requestAnimationFrame(tick)
  }
  function loc(p){const a=flow.layout[p.id];return {x:a.x+p.x,y:a.y+p.y}}
  function curve(a,b,type,lead=0){
   // A model shared by stacked agents may sit above a consumer. Route to
   // the bottom port around the left side instead of through the card.
   if(type==='model'&&a.y<b.y){
    const x=b.x-82,y=b.y+30
    return 'M'+a.x+' '+a.y+' q0 -16 -16 -16 H'+(x+12)+' q-12 0 -12 12 V'+(y-12)+
     ' q0 12 12 12 H'+(b.x-12)+' q12 0 12 -12 V'+b.y
   }
   const dx=type==='flow'?Math.max(46,Math.abs(b.x-a.x-lead)/2):0
   const dy=type==='flow'?0:Math.abs(b.y-a.y)*.65
   return 'M'+a.x+' '+a.y+(lead?' h'+lead:'')+' C'+(a.x+lead+dx)+' '+(a.y-dy)+' '+(b.x-dx)+' '+(b.y+dy)+' '+b.x+' '+b.y
  }
  function decisionCurve(a,b,edge){
   // A direct decision can bypass the steps on its other exit. Leave
   // the input to the join clear and keep the wire outside those cards.
   const lower=['reject','no'].includes(edge.out)
   const bands=[]
   let turn=a.x+76
   for(const n of flow.nodes){
    const p=flow.layout[n.id],[w,h]=size(n)
    if(p.x<a.x+70||p.x+w>b.x-56)continue
    bands.push([p.y-36,p.y+h+36])
    turn=Math.max(turn,p.x+w+8)
   }
   if(!bands.some(([top,bottom])=>Math.min(a.y,b.y)<bottom&&Math.max(a.y,b.y)>top))
    return curve(a,b,'flow',30)
   const y=freeY(a.y,lower,bands)
   const cx=(turn+b.x)/2
   return 'M'+a.x+' '+a.y+' h30 C'+(a.x+58)+' '+a.y+' '+(a.x+48)+' '+y+' '+(a.x+76)+' '+y+
    ' H'+turn+' C'+cx+' '+y+' '+cx+' '+b.y+' '+b.x+' '+b.y
  }
  function feedbackRoutes(){
   const routes=new Map()
   for(const e of feedbackEdges(flow)){
    const from=flow.layout[e.from],to=flow.layout[e.to]
    const source=node(e.from),outputs=ports(source).filter(p=>p.dir==='out')
    const lower=outputs.length>1?outputs.findIndex(p=>p.name===e.out)>=outputs.length/2:from.y>to.y+size(node(e.to))[1]
    const side=lower?1:-1
    let start=from.x+size(source)[0]+36,finish=to.x-44
    for(const [prior,r] of routes){
     if(r.side!==side)continue
     if(prior.from===e.from)start+=12
     if(prior.to===e.to)finish-=12
    }
    if(Math.abs(start-finish)<24)finish=start-24
    const cx=(start+finish)/2
    const left=Math.min(start,finish,cx-110),right=Math.max(start,finish,cx+110)
    // Take the nearest free return lane. A cycle inside a parallel branch
    // must not wrap around the cards on all the other rows.
    const bands=[]
    for(const n of flow.nodes){
     const p=flow.layout[n.id]
     const [w,h]=size(n)
     if(p.x<right&&p.x+w>left)bands.push([p.y-36,p.y+h+36])
    }
    for(const r of routes.values()){
     if(r.left<right&&r.right>left)bands.push([r.y-40,r.y+40])
    }
    const lane=lower?Math.max(from.y+size(source)[1],to.y+size(node(e.to))[1])+54:Math.min(from.y,to.y)-54
    const y=freeY(lane,lower,bands)
    routes.set(e,{start,finish,cx,left,right,y,side})
   }
   return routes
  }
  function feedbackCurve(a,b,{start,finish,y,side}){
   const bend=Math.max(-16,Math.min(16,(finish-start)/2))
   return 'M'+a.x+' '+a.y+' H'+(start-16)+' Q'+start+' '+a.y+' '+start+' '+(a.y+side*16)+
    ' V'+(y-side*16)+' Q'+start+' '+y+' '+(start+bend)+' '+y+
    ' H'+(finish-bend)+' Q'+finish+' '+y+' '+finish+' '+(y-side*16)+
    ' V'+(b.y+side*38)+' Q'+finish+' '+(b.y+side*23)+' '+b.x+' '+(b.y+side*6)
  }
  function drawLines(pointer){
   const lines=$('#lines');lines.replaceChildren()
   const returns=feedbackRoutes()
   const markers=[['head','#7687a5'],['return-head','#7854b9'],['visited-head','#10735b'],['selected-head','#4053cd']]
   if(mode==='compare')for(const [id,[,color]] of Object.entries(branchColors))markers.push([id+'-head',color])
   for(const [id,fill] of markers){
    const marker=svg('marker',{id,orient:'auto',markerWidth:9,markerHeight:9,refX:8,refY:4.5,markerUnits:'userSpaceOnUse'},lines)
    svg('path',{d:'M0 0L9 4.5 0 9Z',fill},marker)
   }
   flow.edges.forEach((e,i)=>{
    const source=node(e.from),routed=namedOutputs(source)||isDecision(source)
    const a=loc(ports(source).find(p=>p.dir==='out'&&p.name===e.out))
    const b=loc(ports(node(e.to)).find(p=>p.dir==='in'&&p.name===e.in))
    const route=returns.get(e),current=trace?.currentEdge===e||trace?.activeEdges?.has(e),visited=trace?.path.has(e)
    const flowEdge=e.in==='flow',chosen=(mode==='edge'||mode==='compare')&&edgeIndex===i,active=current||visited
    const accent=chosen || (current && (trace?.replay || streamController))
    const category=pathCategory('edges',e)
    const color=category?branchColors[category][1]:accent?'#4053cd':active?'#10735b':route?'#7854b9':flowEdge?'#7687a5':e.in==='tool'?'#b38039':'#9475bf'
    const head=category?category+'-head':accent?'selected-head':active?'visited-head':route?'return-head':'head'
    if(flowEdge)b.x-=10
    // Branches can converge on the same destination. Keep the insertion
    // buttons by their ports so every branch is individually selectable.
    const d=route?feedbackCurve(a,b,route):isDecision(source)?decisionCurve(a,b,e):curve(a,b,e.in,routed?30:0)
    const group=svg('g',{'data-from':e.from,'data-out':e.out,'data-to':e.to},lines)
    if(route)group.classList.add('feedback')
    if(visited)group.classList.add('visited')
    if(category)group.dataset.compare=category
    if(trace?.replay && active)group.dataset.replay=current?'current':'visited'
    if(current)group.classList.add('current')
    if(source.kind==='fork')group.classList.add('fan-out')
    if(node(e.to).kind==='join')group.classList.add('fan-in')
    const show=event=>{
     revealInspector()
     if(mode==='compare')return inspectVisit('edges',e)
     const inserting=event.currentTarget.classList.contains('insert')
     edgeIndex=i;mode='edge';pending=null;selected=e.from
     drawNodes();inspector()
     if(inserting)$('#actions').closest('details').open=true
     view.focus({preventScroll:true})
    }
    const label='Связь · '+source.label+(routed?' · '+outputTitle(source,e.out):'')+' → '+node(e.to).label
    const hit=svg('path',{class:'wire',role:'button',tabindex:0,'aria-label':label,'aria-pressed':chosen,d,fill:'none',stroke:'transparent','stroke-width':20},group)
    hit.onclick=show
    hit.onkeydown=ev=>{if(ev.key==='Enter'||ev.key===' '){ev.preventDefault();show(ev)}}
    if(category)hit.setAttribute('aria-description',branchColors[category][0])
    const conditional=isDecision(source)||source.kind==='router'
    svg('path',{d,fill:'none',stroke:color,'stroke-width':chosen&&category?6:category?4:current?5:chosen||visited?4:route?2.5:2,'pointer-events':'none',
     ...(flowEdge?{'marker-end':'url(#'+head+')'}:{'stroke-dasharray':'2 6'}),
     ...(flowEdge&&conditional?{'stroke-dasharray':'6 5'}:{})},group)
    if(!flowEdge)return
    let x=routed?a.x+30:(a.x+b.x+10)/2,y=routed?a.y:(a.y+b.y)/2
    if(route){
     const count=trace?.edgeVisits?.get(e)
     const name=!routed&&e.out==='next'?'Повтор':outputTitle(source,e.out)
     const caption='↺ '+(name.length>12?name.slice(0,11)+'…':name)+(count?' ×'+count:'')
     const width=caption.length*8.5+22,center=route.cx-16
     x=center+width/2+19;y=route.y
     const tag=svg('g',{class:'feedback-label',transform:'translate('+center+' '+y+')'},group)
     svg('title',{},tag).textContent='Обратная связь · '+source.label+' · '+name+' → '+node(e.to).label
     svg('rect',{x:-width/2,y:-14,width,height:28,rx:14,fill:active?'#ebfaf3':'#f3efff',stroke:color},tag)
     svg('text',{'text-anchor':'middle',y:5,fill:color},tag).textContent=caption
     tag.onclick=show
    }
    if(mode==='compare')return
    const insert=svg('g',{class:'insert',role:'button',tabindex:0,'aria-label':'Вставить блок между '+source.label+' и '+node(e.to).label+(routed?' · '+e.out:''),transform:'translate('+x+' '+y+')'},group)
    svg('circle',{r:12,fill:'white',stroke:route?color:'#c2d2cd','stroke-width':1.4},insert)
    svg('path',{d:'M-5 0H5 M0 -5V5',stroke:'#426158','stroke-width':1.6},insert)
    insert.onclick=show;insert.onkeydown=hit.onkeydown
   })
   if(pointer&&pending){
    const a=loc(pending),d=pending.dir==='out'?curve(a,pointer,pending.type):curve(pointer,a,pending.type)
    svg('path',{d,stroke:'#12725a','stroke-width':2,fill:'none','stroke-dasharray':'5 3','pointer-events':'none'},lines)
   }
  }
  function compatible(a,b){
   if(a.type!==b.type||a.dir===b.dir)return false
   const [src,dst]=a.dir==='out'?[a,b]:[b,a]
   const from=node(src.id).kind,to=node(dst.id).kind
   if(from==='approval' && src.name==='revise')return agentKind(to)||to==='python'
   if(a.id===b.id)return ['condition','approval'].includes(from)
   if(to==='router')return canRoute(from)
   if(from==='fork')return branchStep(to)||['fork','condition','approval'].includes(to)
   if(to==='join')return branchStep(from)||['condition','approval','router','join'].includes(from)
   return true
  }
  function joinPorts(p){
   if(!pending){pending=p;notify('Выберите подсвеченный порт. Esc отменяет соединение.');render();return}
   if(!compatible(pending,p)){pending=null;notify('Порты несовместимы. Выберите вход и выход одного типа.');render();return}
   const [a,b]=pending.dir==='out'?[pending,p]:[p,pending]
   pending=null
   const e={from:a.id,out:a.name,to:b.id,in:b.name}
   if(flow.edges.some(l=>l.to===e.to&&l.in===e.in&&l.from===e.from&&l.out===e.out)){notify('Такая связь уже есть.');render();return}
   const replaceInput=b.name==='model'||node(e.to).kind==='router'
   const keep=flow.edges.filter(l=>!(replaceInput&&l.to===e.to&&l.in===b.name)&&!(b.name==='flow'&&l.from===e.from&&l.out===e.out))
   if(keep.length>=200){notify('Слишком много связей.');render();return}
   snapshot();flow.edges=[...keep,e];mode='props';selected=b.id
   const feedback=feedbackEdges(flow)
   notify(feedback.has(e)?'Обратная связь добавлена. Проверьте путь к ответу.':keep.length<undo.at(-1).edges.length?'Связь заменена. Можно отменить.':'Связь добавлена.');render()
   if(feedback.size)fit()
  }
  function accessPin(n, card) {
    const config=nodeAccess(n.id)
    const current=trace?.updates.get(n.id)
    const reading=current?.state_inputs
    const writes=Object.keys(current?.state_delta?.writes?.values ?? {})
    const names=reading ? Object.keys(reading.values) : writes
    const badge=btn('',()=>openAccess(n),'access-pin')
    badge.setAttribute('aria-label','Поля State · '+n.label)
    const labels=[]
    if(config?.inferred) labels.push('Из Python · '+(n.config.action ?? n.config.router))
    if(config?.reads.length) labels.push('Читает · '+config.reads.join(', '))
    if(config?.writes.length) labels.push('Пишет · '+config.writes.join(', '))
    if(names.length) {
      const priority=names.find(k=>!['text','question'].includes(k)) ?? names[0]
      badge.classList.add(reading?'reading':'written')
      labels.push((reading?'Входы':'Записано')+' · '+names.join(', '))
      const value=reading ? reading.values[priority]?.value : current.state_delta.writes.values[priority]?.after?.value
      const scalar=['number','boolean'].includes(typeof value)
      const suffix=scalar ? ' = '+value : names.length>1?' +'+(names.length-1):''
      badge.append(el('span','',(reading?'↓ ':'↑ ')+priority+suffix))
    } else if(config) {
      const title=(prefix,keys)=>prefix+keys[0]+(keys.length>1?' +'+(keys.length-1):'')
      if(config.reads.length) badge.append(el('span','',title('↓ ',config.reads)))
      if(config.writes.length) badge.append(el('span','',title('↑ ',config.writes)))
      if(!badge.childElementCount) badge.textContent='State · 0'
    } else {
      badge.classList.add('idle')
      badge.textContent='State'
    }
    badge.title=['Поля State · '+n.label,...labels].join('\n')
    card.append(badge)
  }
  function drawNodes(){
   drawPlayback()
   const root=$('#nodes');root.replaceChildren()
   const flags=new Set(issues.map(x=>x.id))
   for(const n of flow.nodes){
    const [w,h]=size(n),pos=flow.layout[n.id]
    const active=selected===n.id && mode!=='edge' && mode!=='canvas' && mode!=='compare'
    const item=el('div','card '+n.kind+(active?' active':'')+(flags.has(n.id)?' invalid':''))
    if(trace?.visited.has(n.id))item.classList.add('visited')
    const category=pathCategory('nodes',n.id)
    if(category){
     item.dataset.compare=category
     item.style.setProperty('--path-color',branchColors[category][1])
     item.style.setProperty('--path-fill',branchColors[category][2])
     compareTag(n.id,item,category)
    }
    if(trace?.replay && trace.visited.has(n.id))item.dataset.replay='visited'
    if(trace?.replay?.steps[trace.replay.position].id===n.id && !$('#playback').hidden){
     item.dataset.replay='current'
     item.classList.add('playhead')
     item.setAttribute('aria-current','step')
    }
    if(streamController && activeCalls.has(n.id))item.classList.add('calling')
    if(streamController && trace?.activeNodes.has(n.id))item.classList.add('in-flight')
    item.tabIndex=0;item.dataset.id=n.id
    item.setAttribute('role','group')
    item.setAttribute('aria-label','Узел · '+n.label)
    item.setAttribute('aria-controls','inspector')
    Object.assign(item.style,{width:w+'px',height:h+'px',left:pos.x+'px',top:pos.y+'px'})
    const text=el('div');text.append(el('strong','',n.label),el('small','',description(n)))
    item.append(emblem(n.kind),text)
    const marker = mode!=='compare' && debug?.marker(n)
    if (marker) item.append(marker)
    if (mode!=='compare' && executable(n)) accessPin(n,item)
    if (debugging && !streamController && debugResult()?.status === 'paused' && debugResult().debug.next.includes(n.id)) {
      item.classList.add('debug-next')
    }
    const lane=trace?.lanes.get(n.id)
    if(lane && mode!=='compare'){
     item.dataset.branch=lane
     item.append(el('span','lane','Ветка '+lane))
    }
    if(trace?.reviews.has(n.id) && (mode==='run'||mode==='deepseek')){
     item.classList.add('needs-review')
     const review=btn(streamController?'Пауза':'Решить',()=>chooseReview(n.id),'review-button')
     review.disabled=!!streamController
     review.setAttribute('aria-label','Решить · '+n.label)
     review.title='Рассмотреть запрос · '+(lane??n.label)
     item.append(review)
    }
    if(mode!=='compare' && cyclic.has(n.id) && trace?.visits.get(n.id)){
     item.append(el('span','iteration','Итерация '+trace.visits.get(n.id)))
    }
    const modified = codeFile(n)
    if (modified && mode!=='compare' && !item.classList.contains('needs-review')) {
      const marker = el('span','code-mark','</>')
      marker.title = 'Изменён код · ' + modified
      item.append(marker)
    }
    if(agentKind(n.kind)){
     const bar=el('div','resources');bar.append(el('span','','Модель'),el('span','','Инструменты'));item.append(bar)
    }
    for(const p of ports(n)){
     const port=btn('',()=>{},'port')
     port.disabled=mode==='compare'
     const caption=p.dir==='out'?outputTitle(n,p.name):titles[p.name]
     port.title=n.label+' · '+caption+' · '+(p.dir==='out'?'выход':'вход')
     port.setAttribute('aria-label',port.title)
     port.dataset.type=p.type;port.dataset.name=p.name;port.dataset.dir=p.dir;port.port=p
     if(pending&&compatible(pending,p))port.classList.add('match')
     if(pending&&p.id===pending.id&&p.name===pending.name&&p.dir===pending.dir)port.classList.add('source')
     port.style.left=p.x+'px';port.style.top=p.y+'px'
     port.onclick=ev=>{if(ev.detail===0)joinPorts(p)}
     item.append(port)
     if(p.dir==='out'&&(namedOutputs(n)||isDecision(n))){
      const label=el('span','branch',caption);label.title=caption;label.style.top=p.y+'px';item.append(label)
     }
    }
    item.onkeydown=ev=>{if(ev.target===item&&(ev.key==='Enter'||ev.key===' ')){
     ev.preventDefault()
     if(item.classList.contains('needs-review'))return chooseReview(n.id)
     showNode(n)}}
    root.append(item)
   }
   drawLines()
  }
  function field(label,key,obj,choices=null,limit=2000,area=false){
   const wrap=el('label','',label),input=el(choices?'select':area?'textarea':'input')
   input.dataset.field=key
   if(choices)for(const [v,title] of Object.entries(choices))input.add(new Option(title,v))
   input.value=obj[key];if(area)input.rows=5
   if(!choices)input.maxLength=limit
   let changed=false
   input.oninput=()=>{
    if(!changed){snapshot(key==='label');changed=true}
    obj[key]=['max_rounds','iterations'].includes(key)?Number(input.value):input.value
    if(key==='provider')obj.model={fake:'fake',deepseek:'deepseek-flash',openai:'gpt-4.1-mini',chat:'llama3.2'}[obj.provider]
    refresh()
   }
   input.onchange=()=>{changed=false;if(key==='provider')inspector()}
   wrap.append(input);panel.append(wrap)
  }
  function explain(text){panel.append(el('p','note',text))}
  function heading(title,kind){const row=el('div','row title');if(kind)row.append(emblem(kind));row.append(el('h2','',title));panel.append(row)}
  function providerInfo(n) {
    const { provider } = n.config
    const name = flow.name
    const info = el('div', 'stack')
    const status = el('div')
    status.setAttribute('role','status')
    const check = btn('Проверить настройку', inspectKey)
    async function inspectKey() {
      if (!validName(name)) {
        status.textContent = 'Сначала укажите корректное имя схемы.'
        return
      }
      check.disabled = true
      status.textContent = 'Проверяю локальную настройку…'
      try {
        const response = await request('flow-provider', { name, provider })
        const { data } = await response.json()
        if (!response.ok || !data) throw Error()
        if (provider === 'deepseek') status.replaceChildren(deepKeyStatus(keySource(data)))
        else status.textContent = data.configured ? 'Локальный ключ сохранён.' : 'Сохранённый ключ недоступен.'
      } catch {
        status.textContent = 'Не удалось проверить локальный ключ.'
      } finally {
        check.disabled = false
      }
    }
    if (provider === 'deepseek') {
      info.append(status, keyButtons(check))
      // Selecting a card with the pointer can rebuild the inspector twice.
      requestAnimationFrame(() => { if (status.isConnected && !check.disabled) inspectKey() })
    } else {
      explain('Сохраните ключ в карточке OpenAI ниже. Имя агента — ' + name + '.')
      info.append(check, status)
    }
    info.append(el('small', '', 'Проверяется только локальная настройка. Запрос провайдеру не отправляется.'))
    panel.append(info)
  }
  function innerGraph(kind) {
    const captions = {
      loop: 'Повторяйте вызов до стоп-фразы или лимита итераций. Каждый следующий вызов получает предыдущий ответ.',
      parallel: 'Оба агента получают один вход одновременно. Редьюсер объединяет ответы в порядке номеров веток.',
      subgraph: 'Автор получает текст и передаёт черновик редактору. Наружу возвращается только результат второго шага.',
    }
    const wrapper = details('Внутри блока')
    wrapper.open = true
    const map = svg('svg', { viewBox: '0 0 226 ' + (kind === 'subgraph' ? 50 : 86), class: 'inside', role:'img', 'aria-label': captions[kind] }, wrapper)
    const label = (x, y, text) => { svg('text', { x, y }, map).textContent = text }
    const cell = (x, y, width, text) => {
      svg('rect', { x, y, width, height: 28, rx: 6 }, map)
      label(x + width/2, y + 14, text)
    }
    const line = d => svg('path', { d, fill:'none', stroke:'#35785f', 'stroke-width':1.4 }, map)
    if (kind === 'loop') {
      cell(7, 11, 51, 'Агент')
      cell(80, 11, 53, 'Стоп?')
      cell(165, 11, 54, 'Выход')
      line('M58 25h20m-5-4 5 4-5 4 M133 25h30m-5-4 5 4-5 4 M106 39v27H33V41m-4 5 4-5 4 5')
      label(147, 15, 'Да')
      label(68, 56, 'Нет')
    } else if (kind === 'parallel') {
      cell(6, 29, 42, 'Вход')
      cell(65, 8, 63, 'Ветка 1')
      cell(65, 50, 63, 'Ветка 2')
      cell(151, 29, 69, 'Редьюсер')
      line('M48 43h8 M56 64V22h8m-4-4 4 4-4 4 M56 64h8m-4-4 4 4-4 4 M128 22h10v42h-10 M138 43h12m-4-4 4 4-4 4')
    } else {
      cell(5, 11, 44, 'Вход')
      cell(67, 11, 57, 'Автор')
      cell(143, 11, 78, 'Редактор')
      line('M49 25h16m-4-4 4 4-4 4 M124 25h17m-4-4 4 4-4 4')
    }
    wrapper.append(el('p', 'muted', captions[kind]))
    panel.append(wrapper)
  }
  function agentProperties(n) {
    const c = n.config
    const choices = max => Object.fromEntries(Array.from({ length: max }, (_, i) => [i+1, i+1]))
    if (composites.includes(n.kind)) innerGraph(n.kind)
    const labels = {
      loop: 'Инструкция для каждого прохода',
      parallel: 'Инструкция первой ветки',
      subgraph: 'Инструкция автора',
    }
    field(labels[n.kind] ?? 'Системная инструкция', 'instructions', c, null, 2000, true)
    if (n.kind === 'loop') {
      field('Лимит итераций', 'iterations', c, choices(5))
      field('Стоп-фраза в ответе', 'until', c, null, 128)
    }
    if (n.kind === 'parallel' || n.kind === 'subgraph') {
      field(n.kind === 'parallel' ? 'Инструкция второй ветки' : 'Инструкция редактора', 'second_instructions', c, null, 2000, true)
    }
    if (n.kind === 'parallel') field('Редьюсер ответов', 'merge', c, merges)
    field('Лимит вызовов модели', 'max_rounds', c, choices(10))
    if (n.kind !== 'agent') explain('Лимит действует на каждый отдельный запуск агента. Участники используют общую модель и подключённые инструменты.')
  }
  // Commit an entire function reference at once. Publishing each partial
  // identifier while typing would generate many unused Python definitions.
  function operationProperties(n) {
    const parallel = n.kind === 'fork'
    const routing = n.kind === 'router'
    const key = routing ? 'router' : 'action'
    const form = el('form','stack')
    const input = (title, value, max) => {
      const label = el('label','',title)
      const field = el('input')
      field.value = value
      field.maxLength = max
      field.spellcheck = false
      label.append(field)
      form.append(label)
      return field
    }
    const ref = !parallel && input(routing ? 'Функция выбора ветки' : 'Функция Python', n.config[key], 128)
    const branches = namedOutputs(n) && input('Ветки через запятую', n.config.branches.join(', '), 536)
    const message = el('small','')
    const apply = btn('Применить изменения', null, 'compact')
    form.append(message, apply)
    form.oninput = () => {
      apply.disabled = false
      message.textContent = ''
    }
    apply.disabled = true
    form.onsubmit = ev => {
      ev.preventDefault()
      if (busy || node(n.id)!==n || apply.disabled) return
      const name = ref && ref.value.trim()
      if (ref && (!validFunction(name) || name === 'lambda' && n.config[key] !== 'lambda')) {
        message.textContent = 'Укажите имя функции, например prepare или steps.prepare. Лямбда-выражение задаётся в коде.'
        return
      }
      if (branches) {
        const next = branches.value.split(',').map(s=>s.trim())
        if (!(parallel ? validForkBranches(next) : validBranches(next))) {
          message.textContent = 'Укажите от '+(parallel?'2':'1')+' до 8 разных имён. Начните со строчной латинской буквы. Допускаются цифры, дефис и подчёркивание. Имена '+(parallel?'next, exhausted, ':'')+'model и tool заняты.'
          return
        }
        // Keep links by name when reordering, by position for renamed ports.
        const removed = n.config.branches.filter(k=>!next.includes(k))
        const added = next.filter(k=>!n.config.branches.includes(k))
        const changed = flow.edges.filter(e=>e.from===n.id && removed.includes(e.out))
        if (changed.length && removed.length !== added.length) {
          message.textContent = 'Сначала отключите удаляемые ветки или переименуйте их отдельно.'
          return
        }
        snapshot()
        for (const edge of changed) edge.out = added[removed.indexOf(edge.out)]
        n.config.branches = next
      } else snapshot()
      if (ref) {
        if (n.config[key] !== name && nodeAccess(n.id)?.inferred) setAccess(n.id,null)
        n.config[key] = name
      }
      pending = null
      render()
      if(parallel)fit()
    }
    panel.append(form)
    if (parallel) {
      explain('Ветки запускаются одновременно с одинаковым исходным состоянием. Добавьте в каждую хотя бы один шаг. Все пути должны прийти к общему блоку «Объединение».')
      explain('Для вложенной группы нажмите + на стрелке ветки и выберите «Разветвление». У каждой группы своё объединение.')
      explain('Порядок имён определяет порядок результатов. Чтобы переименовать выход, замените его имя в списке.')
      return
    }
    explain(routing ? 'Функция получает State и возвращает имя ветки. Подключите все выходы и проверьте возвращаемые значения в коде.'
                    : 'Функция получает State и возвращает обновления полей. Измените её тело в agent/graph.py.')
    if (!standalone) panel.append(btn('Открыть agent/graph.py', () => projectCode('disk','agent/graph.py',n.config[key],n.id), '', 'code'))
  }
  function revisionPicker(n){
   const link=revisionEdge(n.id)
   const picker=el('select')
   picker.dataset.field='revise'
   picker.add(new Option('Без доработки',''))
   for(const target of revisionTargets(n.id)){
    picker.add(new Option(target.label+' · '+target.id,target.id))
   }
   if(link && ![...picker.options].some(o=>o.value===link.to))picker.add(new Option('Проверьте связь · '+link.to,link.to))
   picker.value=link?.to??''
   picker.onchange=()=>{
    if(!link && flow.edges.length>=200)return notify('Слишком много связей.')
    snapshot()
    if(link)flow.edges.splice(flow.edges.indexOf(link),1)
    if(picker.value)flow.edges.push({from:n.id,out:'revise',to:picker.value,in:'flow'})
    pending=null
    render()
    fit()
   }
   const field=el('label','','Кому вернуть на доработку')
   field.append(picker)
   panel.append(field)
   explain(link?'Комментарий и черновик получит «'+node(link.to).label+'». После доработки потребуется новое согласование.'
     :'Чтобы возвращать ответ с комментарием, соедините выход «Доработка» с предыдущим агентом или узлом Python в этой ветке.')
  }
  function accessLink(n) {
    const access=nodeAccess(n.id)
    const link=btn('Поля State',()=>openAccess(n),'access-link')
    link.setAttribute('aria-label','Поля State')
    if(access?.inferred) link.append(el('small','','Из Python · '+(n.config.action ?? n.config.router)))
    if(access) {
      link.append(el('small','','Читает · '+(access.reads.join(', ')||'—')),
                  el('small','','Пишет · '+(access.writes.join(', ')||'—')))
    } else link.append(el('small','',pythonKinds.includes(n.kind) && pythonEnabled
      ? 'Определение из Python →' : 'Настроить чтение и запись →'))
    return link
  }
  function properties(n){
   if(!n){heading('Соберите схему');explain('Добавьте «Начало», «Агент» и «Ответ». Соедините круглые порты слева направо. Подключите «Модель» к нижнему квадратному порту агента.');return}
   heading(defs[n.kind][0],n.kind)
   const visits=trace?.visits.get(n.id)
   panel.append(el('small','code',n.id+(visits?' · Выполнено '+visits+'×':'')))
   if(executable(n)) {
     panel.append(accessLink(n))
     if (trace?.updates.has(n.id)) showDelta(panel,trace.updates.get(n.id))
   }
   const marker = debug?.marker(n)
   if (marker) {
     marker.className = 'compact'
     marker.textContent = marker.getAttribute('aria-pressed') === 'true' ? 'Снять точку останова' : 'Поставить точку останова'
     panel.append(marker)
   }
   const modified=codeFile(n)
   if(modified&&!pythonKinds.includes(n.kind))panel.append(btn('Изменён '+modified,()=>projectCode('disk',modified),'compact','code'))
   field('Название','label',n,null,80)
   const c=n.config
   if(agentKind(n.kind))agentProperties(n)
   else switch(n.kind){
    case 'python':case 'router':case 'fork':operationProperties(n);break
    case 'join':
     field('Редьюсер ответов','merge',c,joinChoices)
     explain('Объединение ждёт один результат от каждой ветки. Сюда можно подключить оба выхода условия или согласования, а также выход вложенной группы.')
     explain('Первый и последний ответ определяются порядком веток в «Разветвлении».')
     explain('Следующий узел Python получает объединённый text и отдельные ответы в state["branches"].')
     break
    case 'tool':
     field('Функция','name',c,{lookup:'Поиск в справочнике',calculator:'Калькулятор'})
     explain('Агент сам решает, вызывать ли этот инструмент. Укажите его назначение в системной инструкции агента.')
     break
    case 'model':
     field('Провайдер','provider',c,{fake:'Тестовая модель',deepseek:'DeepSeek',openai:'OpenAI',chat:'Ollama'})
     field('ID модели','model',c,null,256)
     if(['openai','deepseek'].includes(c.provider)&&!standalone)providerInfo(n)
     explain(standalone?'Автономный пример имитирует ответы без запросов к модели.':'В Lab все провайдеры заменяются тестовой моделью. Ключ для обучения не нужен.')
     break
    case 'condition':
     if(nodeAccess(n.id)?.reads.length)explain('Условие проверяет выбранные поля State.')
     else field('Поле State','field',c,{question:'question · вопрос',text:'text · текущий текст'})
     field('Операция','operator',c,{contains:'Содержит',equals:'Совпадает с'})
     field('Значение','value',c,null,512)
     explain('Сравнение без учёта регистра. Подключите оба выхода, «Да» и «Нет».')
     break
    case 'approval':
     field('Вопрос для проверки','prompt',c,null,2000,true)
     revisionPicker(n)
     if(branchOf.has(n.id))explain('Ветка '+branchOf.get(n.id).names.join(' / ')+' ждёт отдельного решения.')
     explain('«Да» передаёт исходный или исправленный ответ дальше. «Нет» заменяет его сообщением об отказе.')
     break
    case 'prompt':
     field('Шаблон','template',c,null,2000,true)
     explain('Вставьте {question} или {text}. Результат станет новым значением text. Сам блок не вызывает модель.')
     break
    case 'start':explain('Одна точка входа для всей схемы. Сохраняет входной вопрос в State.question.');break
    case 'end':explain('Завершает текущий маршрут и возвращает State.text. Внешней отправки нет.');break
   }
   const list=el('div','list')
   const relations=flow.edges.filter(e=>e.from===n.id||e.to===n.id)
   if(relations.length){
    list.append(el('h3','','Связи · '+relations.length))
    for(const e of relations){
     const out=e.from===n.id,other=node(out?e.to:e.from),row=el('div','relation')
     const from=node(e.from),port=namedOutputs(from)||isDecision(from)?' · '+outputTitle(from,e.out):''
     const caption=e.in==='flow'?(out?outputTitle(n,e.out)+' → '+other.label:'Из '+other.label+port):other.label
     const show=btn(caption,()=>showNode(other))
     show.prepend(emblem(other.kind))
     const del=btn('',()=>cut(e),'flat','close');del.title='Отключить '+other.label+port;del.setAttribute('aria-label',del.title)
     row.append(show,del);list.append(row)
    }
    panel.append(list)
   }
   if(cyclic.has(n.id)){
    explain('Блок участвует в цикле. Максимум посещений за запуск — '+limit()+'.'+
      (pythonKinds.includes(n.kind)?' В функции Python номер текущего посещения доступен в state["iteration"].':''))
   }else if(['condition','approval','router'].includes(n.kind)){
    explain('Для цикла верните одну ветку к предыдущему блоку и оставьте путь к «Ответу».')
   }
   if(agentKind(n.kind)&&!links(n.id,'model').length)explain('Нужна модель. Добавьте её на холст и соедините квадратные порты.')
   panel.append(btn('Удалить блок',remove,'delete','trash'))
  }
  function inParallelBranch(edge){
   if(node(edge.to).kind==='join'||branchOf.has(edge.to))return true
   // In a partially wired draft a branch may not have a join yet.
   // Search all predecessors, including alternative exits and cycles.
   const parents=new Set([edge.from])
   for(const id of parents){
    if(node(id).kind==='fork'||branchOf.has(id))return true
    if(node(id).kind==='join')continue
    for(const e of flow.edges)if(e.in==='flow'&&e.to===id)parents.add(e.from)
   }
   return false
  }
  function edgePanel(){
   const e=flow.edges[edgeIndex]
   if(!e){mode='props';properties(node(selected));return}
   const source=node(e.from),target=node(e.to)
   const feedback=feedbackEdges(flow).has(e)
   const kind=e.in!=='flow'?'Подключение ресурса':feedback?'Обратная связь':
    source.kind==='fork'?'Параллельная ветка':isDecision(source)||source.kind==='router'?'Условный переход':
    target.kind==='join'?'Объединение веток':'Переход'
   heading(kind)
   const endpoints=el('div','endpoints')
   const output=resource(e.in)?'Ресурс':'Выход · '+outputTitle(source,e.out)
   const input=resource(e.in)?'Вход · '+titles[e.in]:'Вход'
   for(const [n,port] of [[source,output],[target,input]]){
    const open=btn(n.label,()=>showNode(n))
    open.prepend(emblem(n.kind))
    open.append(el('small','',port))
    endpoints.append(open)
   }
   panel.append(endpoints)
   if(source.kind==='condition')explain('Условие «'+description(source)+'» · '+outputTitle(source,e.out))
   if(source.kind==='approval')explain(source.config.prompt+' · '+outputTitle(source,e.out))
   if(source.kind==='router')explain('Маршрут '+source.config.router+' → '+e.out)
   if(source.kind==='fork')explain('Ветка '+e.out+' · '+source.config.branches.length+' параллельных веток')
   if(target.kind==='join')explain('Редьюсер · '+joinChoices[target.config.merge])
   if(resource(e.in))explain((e.in==='model'?'Модель':'Инструмент')+' · '+description(source))
   if(feedback)explain('Лимит посещений каждого блока · '+limit())
   if(trace)panel.append(el('p','pill','Проходов по связи · '+(trace.edgeVisits.get(e)??0)))
   if(e.in==='flow'){
    const actions=el('div');actions.id='actions'
    const inside=inParallelBranch(e)
    for(const k of ['prompt','agent','fork','condition','approval',...(pythonEnabled?pythonKinds:[]),...composites]){
     if(source.kind==='approval' && e.out==='revise' && !agentKind(k) && k!=='python')continue
     if(k==='router'&&!canRoute(node(e.from).kind)||node(e.to).kind==='router'&&!canRoute(k)&&k!=='fork')continue
     const b=btn(defs[k][0],()=>add(k,null,e));b.prepend(emblem(k));actions.append(b)
    }
    if(inside)actions.append(el('p','note','Все пути должны прийти к объединению своей группы.'))
    panel.append(details('Вставить блок',actions))
   }
   panel.append(btn('Удалить связь',()=>cut(e),'delete','trash'))
  }
  async function projectCode(sourceMode, file, focusFunction, focusNode) {
    if (busy || signal.aborted || standalone) return
    await sync.poll()
    await sync.flush()
    if (busy || signal.aborted || $('#projectCode')) return
    let saved = false
    openProjectCode({
      editor, request, signal, flow, sync, el, btn, icon, mode: sourceMode, file, focusFunction, focusNode, openPlan: preview,
      onSaved(data) {
        const { path, changed } = data
        saved = true
        plan = null
        if (data.spec) sync.saved(data)
        else if (path.startsWith('agent/')) {
          modifiedFiles = modifiedFiles.filter(f => f !== path)
          if (changed) modifiedFiles.push(path)
          drawNodes()
        }
        if (created?.check) {
          const files = new Set(created.check.changed_files)
          if (changed) files.add(path)
          else files.delete(path)
          created.check.changed_files = [...files]
        }
      },
      onClose() {
        if (signal.aborted) return
        sync.poll()
        if (!saved) return
        if (canvasOnly) resetRuns()
        canvasOnly = false
        if (mode === 'run') openRun()
        else if (mode === 'deepseek') openDeep()
        else inspector()
      },
    })
  }
  function pythonSnippet(text) {
    const pre = el('pre')
    renderSource(pre, 'snippet.py', text)
    panel.append(pre)
  }
  function sourceButton(n) {
    if (standalone) return
    const file = {
      model: 'adapters', tool: 'tools', agent: 'nodes', condition: 'nodes',
      approval: 'graph', prompt: 'nodes', loop: 'groups', parallel: 'groups', subgraph: 'groups',
    }[n?.kind] ?? 'graph'
    const path = 'agent/' + file + '.py'
    const target = n?.config.action ?? n?.config.router ?? ({
      model:'load_model', tool:n?.config.name, agent:'answer', condition:'execute', prompt:'execute',
      fork:'_split', join:'_join', approval:'_apply_review', loop:'run_group', parallel:'run_group', subgraph:'run_group',
    }[n?.kind] ?? 'build_graph')
    const jump = btn('Открыть файл проекта', () => projectCode('auto', path, target, n?.id), 'primary', 'code')
    jump.title=path+' · '+target
    panel.append(jump)
    panel.append(btn('Исходный код', () => {
      currentFile = path
      mode = 'source'
      failure = ''
      if (sources) return render()
      send('flow-source', {}, 'Загружаю встроенные исходники…', data => { sources = data.source })
    }))
  }
  function sourcePanel() {
    heading('Исходный код')
    panel.append(btn('К фрагменту', () => { mode = 'python'; render() }))
    showFailure()
    if (!sources) return
    const files = Object.keys(sources).sort()
    if (!files.includes(currentFile)) currentFile = files[0]
    const picker = el('select')
    picker.setAttribute('aria-label', 'Файл Python схемы')
    for (const file of files) picker.add(new Option(file, file))
    picker.value = currentFile
    const code = el('pre')
    renderSource(code, currentFile, sources[currentFile])
    picker.onchange = () => {
      currentFile = picker.value
      renderSource(code, currentFile, sources[currentFile])
    }
    panel.append(picker, el('small', '', 'Встроенный шаблон генератора. Правки вашего проекта здесь не отображаются.'), code)
  }
  function python(n) {
    heading('Соответствие в Python')
    explain('Учебный фрагмент для выбранного блока. Реализация проекта находится в agent/graph.py, agent/nodes.py и agent/groups.py.')
    if (!n) return sourceButton()
    const q = JSON.stringify, c = n.config
    const access = nodeAccess(n.id)
    if (access?.inferred) {
      explain('Из Python · '+(c.action ?? c.router)+' · Читает · '+(access.reads.join(', ')||'—')+' · Пишет · '+(access.writes.join(', ')||'—'))
      panel.append(btn('Поля State',()=>openAccess(n),'compact'))
    } else if (access) {
      pythonSnippet('STATE_ACCESS = {\n    '+q(n.id)+': '+q(access)+',\n}')
      explain('Фрагмент настроек этого блока. Все записи STATE_ACCESS находятся в agent/graph.py.')
      panel.append(btn('Поля State',()=>openAccess(n),'compact'))
    }
    const routes = flow.edges.filter(e => e.from === n.id && e.in === 'flow')
    const name = id => node(id)?.kind === 'end' ? 'END' : id ? q((pythonEnabled ? '' : 'node_') + id) : '...'
    const target = routes.find(e => e.out === 'next')?.to
    const next = name(target)
    if (n.kind==='approval') {
      const code=['graph.add_node('+q(n.id)+', step('+q(n.id)+', approval='+q(c.prompt)+'))',
        'graph.add_conditional_edges('+q(n.id)+', _builtin_route, {']
      for(const edge of routes)code.push('    '+q(edge.out)+': '+(node(edge.to)?.kind==='end'?'END':q(edge.to))+',')
      pythonSnippet([...code,'})'].join('\n'))
      explain(branchOf.has(n.id)
        ? 'Согласование приостанавливает только эту ветку. Когда остальные ветки закончат работу или тоже остановятся, interrupt сохранит запросы. Ответ по ID продолжит выбранный путь.'
        : 'interrupt ожидает решения человека. Команда Command(resume=…) продолжает выполнение через approve или reject.')
      if(revisionEdge(n.id))explain('Выход revise передаёт текущий text и замечание из state["review"]["comment"] в следующую итерацию. Правки конкретного запуска сохраняются в контрольной точке.')
      return sourceButton(n)
    }
    const group = n.kind==='fork' ? parallelGroups.get(n.id)
      : [...parallelGroups.values()].find(g=>n.kind==='join'?g.join===n:node(target)?.kind==='join'&&g.paths.some(p=>p.tails.has(n)))
    if (group) {
      const {fork,join,paths} = group
      const code = [
        'graph.add_node(' + q(fork.id) + ', step(' + q(fork.id) + ', branches=' + q(fork.config.branches) + '))',
        'graph.add_node(' + q(join.id) + ', step(' + q(join.id) + ', merge=' + q(join.config.merge) + '))',
        ...paths.map(p=>'graph.add_edge(' + q(fork.id) + ', ' + q(p.steps[0].id) + ')'),
      ]
      const fixed=paths.every(p=>p.tails.size===1&&!['router','condition','approval'].includes([...p.tails][0].kind))
      if (fixed) {
        code.push('graph.add_edge(' + q(paths.map(p=>[...p.tails][0].id)) + ', ' + q(join.id) + ')')
      } else {
        for(const path of paths)for(const tail of path.tails){
          if(['router','condition','approval'].includes(tail.kind)){
            const owner=tail.kind==='router'?links(tail.id,'flow')[0]:tail
            const choose=tail.kind!=='router'?'_builtin_route':tail.config.router==='lambda'?'lambda state: ...':tail.config.router
            const choices=flow.edges.filter(e=>e.from===tail.id).map(e=>q(e.out)+': '+q(e.to))
            code.push('graph.add_conditional_edges('+q(owner.id)+', '+choose+', {'+choices.join(', ')+'})')
          }else code.push('graph.add_edge('+q(tail.id)+', '+q(join.id)+')')
        }
      }
      pythonSnippet(code.join('\n'))
      explain(fixed?'Список в add_edge задаёт ожидание всех перечисленных узлов. Вложенное объединение тоже может быть последним узлом ветки.':'Ветка может завершиться разными переходами. При сборке графа Builder ждёт по одному результату от каждой ветки, учитывая выбранный маршрут.')
      explain('Внутри ветки state["branch_path"] хранит путь к ней. После объединения state["branches"] содержит ответы этой группы.')
      return sourceButton(n)
    }
    const router = n.kind === 'router' ? n : node(target)?.kind === 'router' ? node(target) : null
    if (router || n.kind === 'python') {
      const source = n === router ? links(n.id,'flow')[0] : n
      const id = source?.kind === 'start' ? 'START' : source ? q(source.id) : '...'
      const callable = fn => fn === 'lambda' ? 'lambda state: ...' : fn
      const code = []
      if (source?.kind === 'python') code.push('graph.add_node(' + id + ', ' + callable(source.config.action) + ')')
      if (router) {
        code.push('graph.add_conditional_edges(', '    ' + id + ', ' + callable(router.config.router) + ', {')
        for (const key of router.config.branches) {
          const to = flow.edges.find(e => e.from === router.id && e.out === key)?.to
          code.push('        ' + q(key) + ': ' + (node(to)?.kind === 'end' ? 'END' : to ? q(to) : '...') + ',')
        }
        code.push('    },', ')')
      } else code.push('graph.add_edge(' + id + ', ' + next + ')')
      pythonSnippet(code.join('\n'))
      return sourceButton(router ?? n)
    }
    const active = links(n.id, 'model')[0], tools = links(n.id, 'tool')
    const snippets = {
      loop: [
        'inner = StateGraph(Work)',
        'inner.add_node("run", run_agent)',
        'inner.add_edge(START, "run")',
        'inner.add_conditional_edges(',
        '    "run", lambda s: END if (',
        '        s["rounds"] >= ' + c.iterations,
        '        or ' + q(c.until) + '.casefold() in s["text"].casefold()',
        '    ) else "run",',
        ')',
      ],
      parallel: [
        'def merge_branches(left, right):',
        '    if left.keys() & right.keys():',
        '        raise ValueError("Duplicate parallel branch")',
        '    return left | right',
        '',
        'class Work(TypedDict, total=False):',
        '    text: str',
        '    branches: Annotated[dict[str, str], merge_branches]',
        '',
        'inner = StateGraph(Work)',
        'inner.add_node("one", branch_one)',
        'inner.add_node("two", branch_two)',
        'inner.add_node("combine", combine)',
        'inner.add_edge(START, "one")',
        'inner.add_edge(START, "two")',
        'inner.add_edge(["one", "two"], "combine")',
        'inner.add_edge("combine", END)',
        '# Выбранный режим — ' + c.merge,
      ],
      subgraph: [
        'inner = StateGraph(Work)',
        'inner.add_node("author", author)',
        'inner.add_node("editor", editor)',
        'inner.add_edge(START, "author")',
        'inner.add_edge("author", "editor")',
        'inner.add_edge("editor", END)',
      ],
    }
    let snippet = ''
    if (agentKind(n.kind)) {
      if (snippets[n.kind]) {
        innerGraph(n.kind)
        pythonSnippet([...snippets[n.kind], 'subgraph = inner.compile(checkpointer=False)'].join('\n'))
      }
      snippet = [
        'from langchain.agents import create_agent',
        'from langchain.agents.middleware import ModelCallLimitMiddleware',
        '',
        'agent = create_agent(',
        '    model=' + (active ? 'models[' + q(active.id) + ']' : '...') + ',',
        '    tools=[' + tools.map(t => t.config.name).join(', ') + '],',
        '    system_prompt=' + q(c.instructions) + ',',
        '    middleware=[',
        '        ModelCallLimitMiddleware(',
        '            run_limit=' + c.max_rounds + ',',
        '            exit_behavior="error",',
        '        )',
        '    ],',
        '    checkpointer=False,',
        ')',
        '',
        '# execute перехватывает',
        '# ModelCallLimitExceededError.',
        'graph.add_node(' + name(n.id) + ', execute)',
        'graph.add_conditional_edges(',
        '    ' + name(n.id) + ', lambda s: s["route"],',
        '    {"next": ' + next + ', "exhausted": END},',
        ')',
      ].join('\n')
    } else if (n.kind === 'start') {
      snippet = 'graph = StateGraph(State)\ngraph.add_edge(START, ' + next + ')'
    } else if (n.kind === 'end') {
      snippet = flow.edges.filter(e => e.to === n.id).map(e => '# ' + e.from + ' → ' + e.out + '\n' +
        (['prompt','python'].includes(node(e.from).kind) ? 'graph.add_edge(' + name(e.from) + ', END)' : 'targets[' + q(e.out) + '] = END')).join('\n') || '# В таблице маршрутов добавьте END'
    } else if (n.kind === 'tool') {
      snippet = 'from langchain.tools import tool\n\n@tool\ndef ' + c.name + '(' + (c.name === 'lookup' ? 'query: str' : 'a: float, b: float') + ') -> str:\n    """' +
        (c.name === 'lookup' ? 'Поиск по справочнику.' : 'Сложение двух чисел.') + '"""\n    ...'
    } else if (n.kind === 'model') {
      snippet = 'models[' + q(n.id) + '] = ' + (c.provider === 'fake' ? 'FakeModel()' : 'chat_model(\n    ' + q(c.provider) + ',\n    model_id=' + q(c.model) + '\n)')
    } else if (n.kind === 'prompt') {
      const inputs = access?.reads.length ? '{**state, "text": _state_input(state, '+q(access.reads)+', None)}' : 'state'
      snippet = 'def prompt(state):\n    return {"text": render(\n        ' + q(c.template) + ', '+inputs+'\n    )}\n\ngraph.add_edge(' + name(n.id) + ', ' + next + ')'
    } else {
      const input = access?.reads.length ? '_state_input(state, '+q(access.reads)+', None)' : 'state[' + q(c.field) + ']'
      snippet = 'def route(state):\n    value = '+input+'.casefold()\n    match = ' + q(c.value) + '.casefold() ' + (c.operator === 'equals' ? '==' : 'in') + ' value\n    return "yes" if match else "no"\n\n'
      snippet += 'graph.add_conditional_edges(\n    ' + name(n.id) + ', route, {\n' +
        routes.map(e => '        ' + q(e.out) + ': ' + name(e.to) + ',').join('\n') + '\n    },\n)'
    }
    pythonSnippet(snippet)
    sourceButton(n)
  }

  // The host chooses the project root and executes only the embedded
  // builder. Never serialize the inspector, provider fields or the DOM.
  function request(action, inputs, requestSignal = signal) {
    const url = new URL('ai-infra/modules/langgraph-builder/' + action, document.baseURI)
    return fetch(url, {
      method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error', signal: requestSignal,
      headers: { 'content-type': 'application/json', 'x-ai-infra-view': '1' },
      body: JSON.stringify({ cwd, sessionId, inputs }),
    })
  }
  async function send(action, inputs, message, done) {
    const withoutDiagram = action === 'flow-provider' || action === 'flow-source'
    if (busy || signal.aborted || standalone || (issues.length && !withoutDiagram)) return
    busy = true
    failure = ''
    const pending = $('#pending')
    pending.replaceChildren(el('span', '', message))
    $('header').inert = $('main').inert = true
    try {
      const response = await request(action, withoutDiagram ? inputs : { ...inputs, spec: flow })
      const payload = await response.json()
      if (signal.aborted) return
      if (!response.ok || !payload.data) {
        failure = payload.error || 'Сервис не смог выполнить действие. Повторите попытку.'
      } else {
        await done(payload.data)
      }
    } catch {
      failure = 'Не удалось получить ответ LangGraph Builder. Проверьте подключение к рабочей папке.'
    } finally {
      if (!signal.aborted) {
        $('header').inert = $('main').inert = busy = false
        pending.replaceChildren()
        render()
      }
    }
  }

  function showFailure() {
    if (!failure) return
    const err = el('p', 'note caution', failure)
    err.setAttribute('role', 'alert')
    panel.append(err)
  }

  function details(title, ...children) {
    const item = el('details')
    item.append(el('summary', '', title), ...children)
    return item
  }

  function showProblems() {
    heading('Проверка схемы')
    for (const { id, msg, key } of issues) {
      panel.append(btn(msg, () => {
        if (id) {
          selected = id
          mode = 'props'
          render()
          reveal()
          if (key) panel.querySelector('[data-field="' + key + '"]')?.focus()
        } else if (key === 'name') {
          $('#name').focus()
        } else {
          notify(msg)
        }
      }, 'error'))
    }
  }

  function preview() {
    if (issues.length) return openRun()
    pending = plan = created = null
    mode = 'plan'
    send('flow-plan', {}, 'Проверяю схему и готовлю список файлов…', value => { plan = value })
  }

  function planPanel() {
    if (issues.length) return showProblems()
    if (created) {
      heading(created.outcome === 'already_created' ? 'Уже создан' : 'Проект создан')
      panel.append(el('p', 'code', created.target))
      panel.append(btn('Открыть код проекта', () => projectCode('disk'), 'primary', 'code'))
      const report = created.check
      const ok = report && !report.issues?.length && !report.changed_files?.length
      panel.append(el('p', ok ? 'note' : 'note caution', ok
        ? 'Файлы проверены. Среда Python и зависимости устанавливаются отдельно.'
        : 'Проект изменён. Перед запуском в Lab или DeepSeek проверьте сохранённый код.'))
      panel.append(el('p', '', 'Инструкции по запуску находятся в README.md. Для следующей правки откройте source.flow.json из папки проекта.'))
      if (flow.nodes.some(n => n.config.provider === 'deepseek')) {
        explain('Для DeepSeek используется ключ агента «' + flow.name + '» или общий ключ вверху вкладки. Модель задаётся в схеме.')
        if (openDefaultKey) panel.append(btn('Настроить общий ключ', () => openDefaultKey()))
      }
      if (flow.nodes.some(n => n.config.provider === 'openai')) {
        explain('Для OpenAI сохраните ключ в карточке провайдера ниже. Имя агента — ' + flow.name + '.')
      }
      panel.append(btn('Разобрать в Lab', openRun, 'primary', 'play'))
      return
    }
    heading('План проекта')
    showFailure()
    if (!plan) {
      panel.append(btn('Проверить заново', preview))
      return
    }
    panel.append(el('p', 'code', plan.target))
    panel.append(btn('Предпросмотр кода', () => projectCode('preview'), '', 'code'))
    const list = el('ul')
    for (const file of plan.files) list.append(el('li', 'code', file))
    panel.append(details('Файлы проекта · ' + plan.files.length, list))
    const limits = plan.limits
    const blocks = el('div', 'stack')
    if (cyclic.size) blocks.append(el('strong', 'iteration', 'Лимит итераций на блок — ' + limit()))
    for (const agent of limits.agents) {
      const model = links(agent.id, 'model')[0].config
      const tools = links(agent.id, 'tool').map(n => n.config.name)
      blocks.append(el('p', '', node(agent.id).label + ' · ' + model.provider + ' / ' + model.model),
        el('small', '', 'Лимит вызовов модели — ' + agent.max_rounds + (tools.length ? '. Инструменты — ' + tools.join(', ') : '. Без инструментов')))
      if (agent.max_invocations) blocks.append(el('small', '', 'До ' + agent.max_invocations + ' запусков агента и ' + agent.max_total_rounds + ' вызовов модели за проход.'))
    }
    blocks.append(el('small', '', 'Попыток — ' + limits.max_attempts + '. Тайм-аут — ' + limits.timeout_seconds + ' с.'))
    panel.append(blocks)
    const extras = plan.providers.filter(provider => provider !== 'fake')
    if (extras.length) explain('Зависимости для запуска — langchain, langgraph и дополнения ' + extras.join(', ') + '.')
    if (plan.warnings.length) {
      const warnings = el('ul')
      for (const text of plan.warnings) warnings.append(el('li', '', text))
      panel.append(details('Сообщения генератора · ' + plan.warnings.length, warnings))
    }
    if (plan.warnings.some(w => w.includes('TARGET_CONFLICT'))) {
      panel.append(el('p', 'note caution', 'Папка уже занята. Измените имя схемы вверху, чтобы сохранить существующий проект.'))
      return
    }
    explain('Подтвердите запись этих файлов в указанную папку. Текст инструкций сохранится в проекте. Секреты в него не включайте.')
    panel.append(btn('Создать проект', () => {
      if (!plan) return
      send('flow-create', { plan_id: plan.plan_id }, 'Создаю и проверяю файлы…', async result => {
        created = result
        await sync.connect()
      })
    }, 'primary', 'check'))
    if (failure) panel.append(btn('Обновить план', preview))
  }

  function switchRun(useDebug, paid = false) {
    if (busy) return
    revealInspector()
    if (debugging !== useDebug) {
      resetRuns()
      debugging = useDebug
      debugProvider = 'run'
    }
    if (paid || useDebug && debugProvider === 'deepseek') openDeep()
    else openRun()
  }

  function debugCommand(command, edit = {}) {
    const current = debugResult()
    if (!debugging || current?.status !== 'paused' || needsTrust()) return
    const paid = mode === 'deepseek'
    const inputs = { thread_id:current.thread_id, action:command === 'edit' ? 'edit' : 'recover' }
    if (command !== 'edit' && paid) {
      if (!deep.ready || !deep.key || deep.uncertain) return
      inputs.confirmed = true
    }
    inputs.debug = command === 'edit' ? edit : {mode:command}
    runStream(inputs)
  }

  function openRun() {
    if (busy) return
    pending = gesture = null
    mode = 'run'
    if (debugging) debugProvider = mode
    failure = ''
    if (live) highlight()
    else if (!standalone) trace = null
    if (standalone || issues.length) return render()
    runStream({ action: 'threads' })
  }

  function newID() {
    return 'lab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
  }

  function execute(action, values = {}) {
    const id = action === 'fork' ? newID() : live?.thread_id ?? labID.trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id)) return notify('Укажите ID потока латиницей или цифрами. Также допустимы точки, дефисы и подчёркивания.')
    if (action === 'start' && !labQuestion.trim()) return notify('Введите вопрос.')
    runStream({ action, thread_id: id, ...values })
  }

  // Only metadata is read on opening a panel. No project imports, including
  // for status, until the user trusts this exact snapshot and requests a run.
  function projectRevision() {
    return canvasOnly ? null : project?.revision
  }

  function needsTrust() {
    return !!projectRevision() && trustedRevision !== projectRevision()
  }

  function runButton(...args) {
    const button = btn(...args)
    button.disabled = needsTrust()
    return button
  }

  function changeSource(canvas) {
    if (busy || canvas && usesPython()) return
    resetRuns()
    canvasOnly = canvas
    if (mode === 'run') openRun()
    else openDeep()
  }

  function sourceLabel() {
    const version = projectRevision()
    return version ? 'Код проекта · ' + version.slice(0, 10) : 'Схема · встроенный код'
  }

  function runSource(target = panel) {
    const custom = usesPython()
    if (custom && !projectRevision()) {
      explain('Функции узлов и роутеров хранятся в agent/graph.py. Откройте source.flow.json из папки проекта, чтобы запустить сохранённый код.')
      panel.append(btn('Проверить файлы проекта', () => changeSource(false)))
      return false
    }
    if (!project && !canvasOnly) {
      panel.append(btn('Проверить файлы проекта', () => changeSource(false)),
        btn('Использовать встроенный код', () => changeSource(true)))
      return false
    }
    if (!canvasOnly && !project.available) {
      target.append(el('small', '', sourceLabel()))
      return true
    }
    const box = el('div', 'stack run-source')
    const picker = el('select')
    picker.setAttribute('aria-label', 'Источник запуска')
    picker.add(new Option('Код проекта на диске', 'disk'))
    if (!custom) picker.add(new Option('Схема · встроенный код', 'canvas'))
    else {
      picker.disabled = true
      box.append(el('small','','Для узлов Python и роутеров нужен код проекта.'))
    }
    picker.value = canvasOnly ? 'canvas' : 'disk'
    picker.onchange = () => changeSource(picker.value === 'canvas')
    box.append(picker)
    if (!canvasOnly) {
      const row = el('div','row spread')
      const version = el('small','code', project.revision.slice(0, 10))
      version.title = project.revision
      row.append(version, btn('Проверить код', () => projectCode('disk', project.changed_files[0]), '', 'code'))
      box.append(row)
      if (project.changed_files.length) box.append(el('small', '', 'Изменены файлы запуска · ' + project.changed_files.join(', ')))
      const label = el('label','trust')
      const trust = el('input')
      trust.type = 'checkbox'
      trust.checked = !needsTrust()
      trust.onchange = () => {
        trustedRevision = trust.checked ? project.revision : null
        inspector()
      }
      if (!trust.checked) box.append(el('small', '', 'Python работает с вашими правами и имеет доступ к файлам и сети. При платном запуске он получит ключ DeepSeek.'))
      label.append(trust, 'Доверяю этой версии кода')
      box.append(label)
    }
    target.append(box)
    return true
  }

  // A saved run keeps its source available for inspection. A new or
  // changed revision always shows the trust prompt before any action.
  function runSettings(thread, paid) {
    const settings = details('Параметры запуска', el('small', 'code', (paid ? 'DeepSeek' : 'Python') + ' · ' + thread))
    return runSource(needsTrust() ? panel : settings) ? settings : null
  }

  function acceptLabResult(action, data, position) {
    if (action === 'fork') {
      parentRun = { id: live.thread_id, question: live.question, text: live.text }
    } else if (action === 'start' || action === 'branch' || action === 'status' && data.thread_id !== live?.thread_id) {
      parentRun = null
    }
    live = data
    labID = data.thread_id
    labQuestion = data.question ?? labQuestion
    if (!threads.includes(labID)) threads.push(labID)
    index = position
    highlight()
  }

  // Replay only the observed path. Model and tool calls are nested events,
  // not extra graph transitions. END is reached through the actual output.
  function frames(snapshot = live) {
    const start = flow.nodes.find(n => n.kind === 'start')
    let completed = 0
    const result = [{ id: start.id, kind: 'start', out: 'next', revision: 0, text: '', completed }]
    const counts = new Map()
    // Each fork snapshots its input. Nested joins publish only into their
    // enclosing lane. A sibling may still be running at either level.
    const splits=new Map(), outputs=new Map()
    for (const raw of snapshot.trace) {
      const path=branchOf.get(raw.id)
      const step=path && !raw.branch_path ? {...raw,branch_path:path.names} : raw
      const iteration = step.iteration ?? (counts.get(step.id) ?? 0) + 1
      counts.set(step.id, iteration)
      const input=step.kind==='join'?splits.get(step.fork):outputs.get(path)
      for (const call of step.calls ?? []) {
        const previous = input ?? result.at(-1)
        result.push({
          ...call, owner: step.id, iteration, completed, result: call.text + (call.truncated ? '…' : ''), resultTruncated:call.truncated,
          fork:step.fork, branch:step.branch, branch_path:step.branch_path, input,
          text: previous.text, truncated: previous.truncated, revision: previous.revision,
        })
      }
      result.push({ ...step, iteration, input, completed: ++completed })
      if (step.kind==='fork') {
        splits.set(step.id,step)
        for(const child of parallelGroups.get(step.id)?.paths??[])outputs.set(child,step)
      }
      if(path)outputs.set(path,step)
    }
    if (snapshot.status === 'waiting') {
      for (const request of snapshot.approvals ?? [snapshot]) {
        const path = branchOf.get(request.node_id)
        result.push({ ...waitingFrame(request), input:outputs.get(path), completed,
          iteration: request.iteration ?? (counts.get(request.node_id) ?? 0) + 1 })
      }
    } else if (['completed', 'rejected'].includes(snapshot.status)) {
      const last = result.at(-1)
      const target = flow.edges.find(e => e.from === last.id && e.out === last.out)?.to
      if (node(target)?.kind === 'end') {
        result.push({ id: target, kind: 'end', text: snapshot.text ?? last.text, revision: last.revision, status: snapshot.status, completed })
      }
    }
    return result
  }

  function waitingFrame(pause) {
    return { id:pause.node_id, kind:'approval', status:'waiting', interrupt_id:pause.interrupt_id,
      text:pause.draft ?? pause.text, revision:pause.revision, iteration:pause.iteration,
      fork:pause.fork, branch:typeof pause.branch==='string'?pause.branch:undefined, branch_path:pause.branch_path }
  }

  function branchName(step) {
    if (step.kind==='fork' || !step.out || step.kind !== 'router' && step.out === 'next') return ''
    return outputTitle(node(step.id), step.out)
  }

  function iterationLabel(id, iteration) {
    return cyclic.has(id) && iteration ? 'Итерация ' + iteration + ' · ' : ''
  }

  function emptyTrace() {
    return { visited: new Set(), path: new Set(), visits: new Map(), edgeVisits: new Map(), currentEdge: null,
      activeEdges: new Set(), activeNodes: new Set(), arrivals:new Map(),
      reviews:new Map(), updates:new Map(), lanes: new Map(), groups:new Map(), group:null }
  }

  const laneName = step => step.branch_path?.join(' / ') || step.branch || ''
  const laneLabel = step => laneName(step) ? 'Ветка ' + laneName(step) + ' · ' : ''

  function traceLane(path) {
    return path && trace.groups.get(path.fork.id)?.lanes.get(path.name)
  }

  function startGroup(step) {
    const group = parallelGroups.get(step.id)
    if (!group) return
    const current={ ...group, iteration:step.iteration, joined:false, lanes:new Map() }
    trace.groups.set(step.id,current)
    const parent=traceLane(group.parent)
    if (parent) parent.children.set(step.id,current)
    else trace.group=current
    for (const path of group.paths) {
      current.lanes.set(path.name,{...path,status:'waiting',count:0,text:'',children:new Map()})
    }
  }

  function markLane(step, running, index) {
    if (step.kind==='join') {
      const group=trace.groups.get(step.fork)
      if(group){
        group.joined=!running && step.status!=='exhausted'
        group.exhausted=step.status==='exhausted'
        group.index=index
      }
    }
    const id=step.owner??step.id
    const path=branchOf.get(id),lane=traceLane(path)
    if(!lane)return
    trace.lanes.set(id,path.names.join(' / '))
    lane.label = node(id)?.label ?? id
    lane.iteration = iterationLabel(id,step.iteration)
    lane.index=index
    if (running || step.owner) {
      lane.status='running'
      lane.text=step.result ?? ''
      return
    }
    if (step.status==='waiting') {
      lane.status='paused'
      lane.text=step.text
      return
    }
    lane.count++
    const group=trace.groups.get(path.fork.id)
    lane.edge=flow.edges.find(e=>e.from===id && e.out===step.out && e.in==='flow')
    lane.status=step.status==='exhausted'?'exhausted':lane.edge?.to===group.join.id?'done':'running'
    const choice=branchName(step)
    if(choice)lane.label+=' → '+choice
    lane.text=(step.text ?? '')+(step.truncated?'…':'')
  }

  function branchMonitor(box, pick, selectedStep) {
    const root=trace.group
    const scroll=box.querySelector('.lanes')?.scrollTop??0
    box.hidden=!root
    box.replaceChildren()
    if(!root)return
    const doneCount=group=>[...group.lanes.values()].filter(l=>l.status==='done').length+' / '+group.lanes.size
    const title=el('strong','',root.exhausted?'Остановлено':root.joined?'Ветки объединены':'Параллельные ветки')
    title.append(el('span','',doneCount(root)))
    const list=el('div','lanes')
    const statuses={blocked:'Ждёт ветки',waiting:'Ожидание',paused:'Нужно решение',running:'В работе',done:'Готово',exhausted:'Лимит',stopped:'Остановлено'}
    function drawGroup(group){
      const nested=!!group.parent
      if(nested){
        const header=el('strong','nested-title',group.fork.label)
        header.append(el('span','',doneCount(group)))
        list.append(header)
      }
      for(const lane of group.lanes.values()){
        const row=pick && lane.index!=null ? btn('',()=>pick(lane.index),'branch-row') : el('div','branch-row')
        const name=lane.names.join(' / ')
        row.dataset.branch=lane.name
        row.dataset.fork=group.fork.id
        row.dataset.path=lane.names.join('/')
        const childPending=lane.status==='running' && [...lane.children.values()].some(child=>!child.joined)
        const status=root.exhausted && ['waiting','running'].includes(lane.status)?'stopped'
          : childPending && !streamController && trace.reviews.size ? 'blocked' : lane.status
        row.dataset.state=status
        if(nested)row.classList.add('nested')
        if(selectedStep && branchOf.get(selectedStep.owner??selectedStep.id)?.fork.id===group.fork.id &&
           laneName(selectedStep)===name)row.classList.add('current')
        const label=el('b','','Ветка '+name)
        label.append(el('small','',statuses[status]))
        const progress=lane.dynamic?'Шагов '+lane.count:lane.count+'/'+lane.steps.length
        row.append(label,el('small','',(lane.iteration??'')+(lane.label??lane.steps[0].label)+' · '+progress))
        if(lane.text)row.append(el('p','',lane.text))
        list.append(row)
        for(const child of lane.children.values())drawGroup(child)
      }
      if(group.joined && pick && group.index!=null){
        const join=btn((nested?group.join.label:'Объединение')+' · '+joinChoices[group.join.config.merge],()=>pick(group.index),'compact')
        join.style.whiteSpace='normal'
        list.append(join)
      }
    }
    drawGroup(root)
    box.append(title,list)
    if(scroll)list.scrollTop=scroll
  }

  function follow(edge) {
    trace.currentEdge = edge
    if (!edge) return
    trace.path.add(edge)
    if(edge.in==='flow')trace.arrivals.set(edge.to,edge)
    trace.edgeVisits.set(edge, (trace.edgeVisits.get(edge) ?? 0) + 1)
  }

  function frameEdges(step) {
    // At a visit limit the graph selected an output but never crossed it.
    if (step.reason === 'iteration_limit' || step.status === 'waiting') return []
    if (step.kind === 'fork') return step.status === 'exhausted' ? [] :
      flow.edges.filter(e => e.from === step.id && e.in === 'flow')
    const edge = flow.edges.find(e => e.from === step.id && (step.owner
      ? e.to === step.owner && e.in === step.kind
      : e.out === step.out && e.in === 'flow'))
    return edge ? [edge] : []
  }

  function recordFrame(step, index) {
    if (step.state_delta) trace.updates.set(step.id,step)
    if (step.status==='waiting') {
      trace.reviews.set(step.id,step)
      trace.visits.set(step.id,step.iteration)
      trace.activeNodes.delete(step.id)
      markLane(step,false,index)
      trace.currentEdge=null
      return
    }
    trace.reviews.delete(step.id)
    trace.visited.add(step.id)
    if (step.owner) trace.visited.add(step.owner)
    if (step.iteration) trace.visits.set(step.owner ?? step.id, step.iteration)
    if (step.fork || step.branch) markLane(step,false,index)
    if (step.kind==='fork') {
      startGroup(step)
      trace.activeEdges.clear()
      trace.currentEdge=null
      if(step.status==='exhausted'){
        trace.group.exhausted=true
        return
      }
      for (const e of frameEdges(step)) {
        follow(e)
        trace.activeEdges.add(e)
      }
      return
    }
    if (!streamController || trace.replay) trace.activeEdges.clear()
    follow(frameEdges(step)[0])
  }

  function highlight(snapshot = live, position = index, steps = frames(snapshot)) {
    trace = emptyTrace()
    if (steps.length > 1 && (snapshot === live || snapshot === deep.result) &&
        (!debugging || ['completed','rejected','exhausted'].includes(snapshot.status))) {
      trace.replay = { snapshot, position, steps, paid: snapshot === deep.result }
    }
    // All outstanding reviews belong to one checkpoint, in no temporal order.
    steps.slice(0, steps[position].status==='waiting' ? steps.length : position + 1).forEach(recordFrame)
    selected = steps[position].id
  }

  function frameLabel(step, paid, compact=false) {
    const caption = paid && step.owner ? callLabel(step) : (step.stage ? step.stage + ' · ' : '') + (node(step.id)?.label ?? step.id)
    const branch = branchName(step)
    const iteration=iterationLabel(step.owner ?? step.id, step.iteration)
    return laneLabel(step) + (compact && iteration ? '↺'+step.iteration+' · ' : iteration) + caption + (branch ? ' → ' + branch : '')
  }

  function pauseReplay() {
    if (replayTimer === null) return
    clearTimeout(replayTimer)
    replayTimer = null
    drawPlayback()
  }

  function drawPlayback() {
    const bar = $('#playback')
    const replay = trace?.replay
    bar.hidden = !replay || !!streamController || !['canvas','props','edge','run','deepseek'].includes(mode) ||
      (replay.paid ? deep.uncertain : labStopped)
    $('#cameraTools').hidden = standalone || (bar.hidden && !['run','deepseek'].includes(mode))
    if ($('#cameraTools').hidden) stopCamera()
    if (bar.hidden) return
    const { steps, position, paid } = replay
    $('#replayBranch').disabled = needsTrust()
    $('#replayBranch').title = needsTrust() ? 'Подтвердите версию кода перед чтением State' : 'Ветка отсюда'
    // A pending parallel approval also has a branch (its lane name).
    // Only saved forks carry a parent thread that can be compared.
    $('#replayCompare').hidden = !replay.snapshot.branch?.parent_id && !currentComparison()
    const frame = steps[position]
    const last = steps.length - 1
    const name = frameLabel(frame, paid)
    const playing = replayTimer !== null
    const play = $('#replayPlay')
    play.replaceChildren(icon(playing ? 'pause' : 'play'))
    play.setAttribute('aria-label', playing ? 'Пауза' : 'Воспроизвести')
    play.title = playing ? 'Пауза' : 'Воспроизвести запись без повторных вызовов модели'
    if ($('#historyPlay')) $('#historyPlay').hidden = playing
    $('#replayFirst').disabled = $('#replayBack').disabled = position === 0
    $('#replayLast').disabled = $('#replayNext').disabled = position === last
    $('#replayCount').textContent = position + ' / ' + last
    $('#replayName').textContent = frameLabel(frame,paid,true)
    $('#replayName').title = name
    const range = $('#replayRange')
    range.max = String(last)
    range.value = String(position)
    range.setAttribute('aria-valuetext', 'Шаг ' + position + ' из ' + last + ' · ' + name)
    const keys = Object.keys(frame.state_delta?.writes?.values ?? {})
    if (!keys.length && position && !frame.owner && frame.kind !== 'end' && frame.status !== 'waiting' &&
        (frame.input ?? steps[position-1]).text !== frame.text) keys.push('text')
    $('#replayKeys').textContent = keys.join(', ')
    $('#replayState').title = 'State · шаг ' + position + (keys.length ? ' · ' + keys.join(', ') : '')
  }

  // Both the inspector and the canvas read the same captured frames. Selecting
  // a node or closing the inspector never changes the playback position.
  function seekReplay(position, { autoplay = false, details = false } = {}) {
    const replay = trace?.replay
    if (!replay || busy || signal.aborted || !replay.steps[position]) return
    const { snapshot, steps, paid } = replay
    clearTimeout(replayTimer)
    replayTimer = null
    pending = gesture = null
    if (paid) deep.position = position
    else index = position
    highlight(snapshot, position, steps)
    const provider = paid ? 'deepseek' : 'run'
    const previousMode = mode
    if (details) { revealInspector(); mode = provider }
    else if (mode !== provider) mode = 'canvas'
    if (autoplay && position < steps.length - 1) {
      replayTimer = setTimeout(() => {
        if (busy || signal.aborted || !editor.isConnected || !view.clientWidth || $('#projectCode') ||
            trace?.replay?.snapshot !== snapshot) return pauseReplay()
        seekReplay(position + 1, { autoplay: true })
      }, 1050 / replaySpeed)
    }
    // Keep the side panel in place, except when a review must be updated.
    if (previousMode !== mode || snapshot.status === 'waiting' && mode === provider) inspector()
    else if (mode === provider) panel.querySelector('.step')?.replaceWith(stepper(snapshot, position, paid))
    drawNodes()
    if (details) {
      const step = panel.querySelector('.step')
      const aside = $('#inspector')
      if (step) aside.scrollTop += step.getBoundingClientRect().top - $('#tabs').getBoundingClientRect().bottom - 10
    }
    if (following) followStep()
    else if (!manualViewport) reveal(undefined, true)
  }

  function toggleReplay() {
    if (replayTimer !== null) return pauseReplay()
    const { steps, position } = trace.replay
    seekReplay(position === steps.length - 1 ? 0 : position + 1, { autoplay: true })
  }

  function prepareBranch() {
    revealInspector()
    const { snapshot, paid, steps, position } = trace.replay
    mode = paid ? 'deepseek' : 'run'
    selected = steps[position].id
    // A call is part of its owner. Only completed trace rows advance the
    // checkpoint cursor, never a tool event, pending review or END marker.
    const frame = steps[position]
    runStream({ action: 'branch-state', thread_id: snapshot.thread_id, step: frame.completed,
      ...(frame.owner && laneName(frame) ? { before:true } : {}) })
  }

  function branchPanel() {
    const { snapshot, paid, position, steps } = trace.replay
    const frame = steps[position]
    const { step, next, checkpoint_id, scopes } = branchDraft
    const provider = paid ? 'deepseek' : 'run'
    heading((frame.owner || frame.status==='waiting' ? 'Ветка перед «'+node(frame.owner??frame.id).label :
      'Ветка после «'+node(frame.id).label)+'»', 'fork')
    showFailure()
    panel.append(el('strong','', 'Шаг '+position+' из '+(steps.length-1)+' · '+frameLabel(frame,paid)),
      el('small', 'code', (paid ? 'DeepSeek' : 'Lab')+' · '+snapshot.thread_id))
    if (frame.owner) explain('Вызов входит в узел «'+node(frame.owner).label+'». Открыт State перед этим узлом.')
    if (step > frame.completed) explain('Параллельные узлы завершились вместе. В контрольную точку вошли и другие узлы этого такта.')
    if (step < frame.completed) explain('Ветка повторно выполнит все параллельные узлы этого такта.')
    explain(branchDraft.terminal === true ? 'Выполнение завершено. Ветка сохранит изменённый результат без следующих узлов.' :
      next.length ? 'Следующие узлы · '+next.map(id=>node(id)?.label??id).join(', ') :
      'Граф продолжится с сохранённой контрольной точки.')
    const editable = scopes.filter(scope=>scope.editable.length)
    if (editable.length) explain('Измените одно или несколько полей State. Правки сохранятся в новой ветке. Исходная история останется без изменений.')
    else explain('В этой точке нет доступных для изменения полей. Выберите другой шаг.')

    let update
    const confirm = el('input')
    confirm.type = 'checkbox'
    const valid = () => update && !needsTrust() && (!paid || confirm.checked && deep.key && deep.ready && !deep.uncertain)
    const proceed = btn('Продолжить в новой ветке', () => {
      if (!valid() || busy) return
      mode = provider
      runStream({
        action: 'branch', thread_id: paid ? 'ds-' + newID().slice(4) : newID(),
        parent_id: snapshot.thread_id, checkpoint_id, step, ...update,
        ...(paid ? { confirmed: true } : {}),
      })
    }, paid ? 'paid' : 'primary','play')
    const validate = () => { proceed.disabled = !valid() }
    // Use a private inspector so its draft cannot leak into a later debug edit.
    const fields = createFlowDebugger({ el, btn, details, node, panel,
      fields: () => flow.state_fields ?? [], trusted: () => !needsTrust() })
    const initial = editable.find(s=>s.path.join(' / ')===laneName(frame)) ?? editable[0]
    fields.inspect({ status:'branch', debug:branchDraft }, paid, false, value => {
      update = value
      validate()
    },initial?.id)
    if (paid) {
      const label = el('label','trust')
      confirm.onchange = validate
      label.append(confirm,'Подтверждаю платный запуск DeepSeek')
      panel.append(el('p','note billing','Продолжение может повторно вызвать модель и инструменты. Изменённые значения State могут попасть в запрос к DeepSeek.'),label)
      if (!deep.ready || !deep.key) explain('Для продолжения подключите ключ DeepSeek и проверьте окружение Python.')
    }
    validate()
    panel.append(proceed,btn('Отмена',()=>{mode=provider;drawNodes();inspector()}))
  }

  // Keep the two recordings separate, including their event logs and cursor.
  // The colored overlay always compares whole paths, not the current prefix.
  function recording(snapshot, position, journal = []) {
    const steps = frames(snapshot)
    const nodes=new Map(),edges=new Map()
    function visit(visits,key,i) {
      if (!visits.has(key)) visits.set(key,[])
      visits.get(key).push(i)
    }
    steps.forEach((s,i)=>{
      visit(nodes,s.id,i)
      for (const edge of frameEdges(s)) visit(edges,edge,i)
    })
    return {
      snapshot, position: position ?? steps.length - 1, journal: [...journal],
      steps,nodes,edges,cursor:steps.length-1,
    }
  }

  // Only compare values projected by Python. Never reconstruct a reducer or
  // infer a field from a sibling lane, a shortened preview or a future frame.
  function scopeValues(snapshot) {
    const fields = new Map()
    const scopes = snapshot.scopes ?? [{path:[],values:{question:snapshot.question,text:snapshot.text}}]
    for (const scope of scopes) for (const [key,value] of Object.entries(scope.values)) {
      fields.set([...scope.path,key].join(' / '), {value,short:scope.truncated?.includes(key)})
    }
    return fields
  }
  function stepValues(record,i) {
    if (i===record.steps.length-1) return scopeValues(record.snapshot)
    const step=record.steps[i]
    const fields=new Map(Object.entries(step.state_delta?.reads?.values??{}))
    for (const [key,change] of Object.entries(step.state_delta?.writes?.values??{})) fields.set(key,change.after)
    if (step.kind==='start') {
      if (!record.snapshot.branch?.parent_id) fields.set('question',{value:record.snapshot.question})
    } else if (step.owner) {
      fields.set('Результат вызова',{value:step.result,short:step.resultTruncated})
    } else {
      if (!fields.has('text')) fields.set('text',{value:step.text,short:step.truncated})
      if (step.revision!=null) fields.set('revision',{value:step.revision})
    }
    return fields
  }
  const known = item => item && !item.short && (item.unset || Object.hasOwn(item,'value'))
  function sameValue(a,b) {
    if (a===b) return true
    if (!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(a)!==Array.isArray(b)) return false
    const keys=Object.keys(a)
    return keys.length===Object.keys(b).length && keys.every(k=>Object.hasOwn(b,k) && sameValue(a[k],b[k]))
  }
  const different = (a,b) => known(a) && known(b) && !sameValue(a.value,b.value)
  function comparison(original,branch,edits=[],scope) {
    const step=branch.snapshot.branch?.step
    const lane=branchOf.get(scope)?.names.join(' / ')
    const split=record=>{
      // The last serialized row of a parallel superstep may be a sibling.
      // Prefer the actual edited lane when its identity is available.
      const local=lane?record.steps.findLastIndex(s=>!s.owner && s.completed<=step && laneName(s)===lane && s.status!=='waiting'):-1
      return local>=0 ? local : record.steps.findIndex(s=>!s.owner && s.completed===step)
    }
    original.split=split(original)
    branch.split=split(branch)
    const splitId=original.steps[original.split]?.id
    const deltas=new Map()
    let divergence
    for (const [id,visits] of original.nodes) {
      const other=branch.nodes.get(id)
      if (!other) continue
      // Repeated visits to one block are aligned by iteration within its
      // lane, independently of calls or concurrent siblings between them.
      for (let i=0;i<Math.min(visits.length,other.length);i++) {
        const a=original.steps[visits[i]], b=branch.steps[other[i]]
        if (a.owner || b.owner || a.iteration!==b.iteration || laneName(a)!==laneName(b)) continue
        // Compare the actual exits taken by the same visit. Model calls and
        // interleaved siblings can change order without changing the route.
        if (a.out!==b.out && a.completed>step && b.completed>step && (!divergence || visits[i]<divergence.original)) {
          const from=frameEdges(a)[0], to=frameEdges(b)[0]
          if (from && to) divergence={key:id,original:visits[i],branch:other[i],from,to}
        }
        if (deltas.has(id)) continue
        const keys=[]
        if (a.kind==='end') {
          const right=scopeValues(branch.snapshot)
          for (const [name,value] of scopeValues(original.snapshot)) if (different(value,right.get(name))) keys.push(name)
        } else {
          const writes=b.state_delta?.writes?.values
          for (const [name,change] of Object.entries(a.state_delta?.writes?.values??{})) {
            if (different(change.after,writes?.[name]?.after)) keys.push(name)
          }
        }
        if (keys.length) {
          deltas.set(id,{keys,original:visits[i],branch:other[i],iteration:a.iteration})
        }
      }
    }
    return {original,branch,edits,scope,splitId,deltas,divergence}
  }

  function currentComparison() {
    const replay = trace?.replay
    const pair = comparisons.get(replay?.paid)
    if (pair && [pair.original.snapshot,pair.branch.snapshot].includes(replay.snapshot)) return pair
  }

  function pathCategory(kind, item) {
    if (mode !== 'compare') return
    const pair = currentComparison()
    if (!pair) return
    const original = pair.original[kind].has(item)
    const branch = pair.branch[kind].has(item)
    return original && branch ? 'common' : original ? 'original' : branch ? 'branch' : null
  }

  function compareTag(id,item,category) {
    const pair=currentComparison()
    const tag=el('span','branch-tag')
    const cursor=['original','branch'].filter(side=>pair[side].steps[pair.visit?.[side]??pair[side].cursor].id===id)
    if (cursor.length) item.dataset.cursor=cursor.length===2?'both':cursor[0]
    if (category!=='common') tag.append(el('span','',category==='original'?'Оригинал':'Ветка'))
    if (id===pair.splitId) {
      const mark=el('span','','Правка')
      mark.title='Точка ветвления'+(pair.edits.length?' · '+pair.edits.join(', '):'')
      tag.append(mark)
    }
    if (pair.deltas.has(id)) {
      const delta=pair.deltas.get(id)
      const merged=node(id).kind==='join'
      if (merged && id!==pair.splitId) tag.append(el('span','','Слияние'))
      const mark=el('span','delta','Δ State')
      mark.title='Что изменилось · '+iterationLabel(id,delta.iteration)+(node(id).kind==='end'?'Итоги':merged?'Результаты слияния':'Записи узла')+
        ' различаются · '+delta.keys.join(', ')
      tag.append(mark)
    }
    item.setAttribute('aria-description',[branchColors[category][0],...Array.from(tag.children,m=>m.title||m.textContent)].join(' · '))
    if(tag.childElementCount)item.append(tag)
  }

  function inspectVisit(kind,key) {
    const pair=currentComparison()
    if (!pair || !pathCategory(kind,key)) return notify('Элемент не посещён в этих запусках.')
    // Inspecting a node/edge is temporary. Keep the two pinned cursors and
    // the playback positions intact until the user explicitly changes them.
    const visit={key}
    for (const side of ['original','branch']) {
      const hits=pair[side][kind].get(key)
      if (!hits) continue
      const prev=pair.visit?.key===key ? pair.visit[side] : null
      visit[side]=prev!=null ? hits[(hits.indexOf(prev)+1)%hits.length] :
        pair.deltas.get(key)?.[side] ?? (hits.includes(pair[side].cursor) ? pair[side].cursor : hits[0])
    }
    previewVisit(pair,visit)
  }

  function previewVisit(pair,visit) {
    pair.visit=visit
    selected=typeof visit.key==='string'?visit.key:visit.key.from
    edgeIndex=flow.edges.indexOf(visit.key)
    drawNodes()
    inspector()
    reveal()
  }

  function compareBranches() {
    revealInspector()
    const { snapshot, paid } = trace.replay
    if (!currentComparison()) {
      // Reopened child threads carry the parent ID, not its State. Load the
      // parent's saved status only after the user asks for a comparison.
      if (!snapshot.branch?.parent_id) return
      mode = paid ? 'deepseek' : 'run'
      if (needsTrust()) return inspector()
      return runStream({ action:'status', thread_id:snapshot.branch.parent_id }, true)
    }
    mode = 'compare'
    const pair=currentComparison()
    pair.visit=null
    edgeIndex=-1
    selected=pair.branch.steps[pair.branch.cursor].id
    drawNodes()
    inspector()
    fit()
  }

  function openRecording(choice) {
    const { snapshot, paid, position } = trace.replay
    const pair = currentComparison()
    pair.visit=null
    const target = pair[choice]
    const current = pair.original.snapshot === snapshot ? pair.original : pair.branch
    current.position = position
    mode = paid ? 'deepseek' : 'run'
    failure = ''
    if (target !== current) {
      current.journal = [...events()]
      events().splice(0,events().length,...target.journal)
      if (debugging) debug.accept(snapshot,target.snapshot,'status')
      acceptResult('status',target.snapshot)
    }
    if (paid) deep.position = target.position
    else index = target.position
    highlight(target.snapshot,target.position)
    drawNodes()
    inspector()
    fit()
  }

  // Load the two actual (masked) checkpoints only on explicit request. This
  // is a read, with the same project trust gate as the branch editor.
  async function inspectFork(pair) {
    if (busy || pair.loading || needsTrust() || standalone || (!project && !canvasOnly)) return
    const paid=trace.replay.paid
    const {step,checkpoint_id}=pair.branch.snapshot.branch
    const revision=projectRevision()
    async function read({snapshot}) {
      const inputs={action:'branch-state',thread_id:snapshot.thread_id,step,spec:flow}
      if (revision) Object.assign(inputs,{project_revision:revision,project_confirmed:true})
      const {data}=await readStream(await request(paid?'flow-live':'flow-lab-live',inputs))
      if (data?.thread_id!==snapshot.thread_id || data.step!==step || !data.scopes ||
          (snapshot===pair.original.snapshot && data.checkpoint_id!==checkpoint_id)) throw Error()
      return scopeValues(data)
    }
    pair.visit=null
    pair.atFork=true
    pair.original.cursor=pair.original.split
    pair.branch.cursor=pair.branch.split
    selected=pair.splitId
    edgeIndex=-1
    pair.loading=!pair.points
    drawNodes()
    inspector()
    reveal()
    if (!pair.loading) return
    try {
      pair.points=await Promise.all([read(pair.original),read(pair.branch)])
    } catch {
      pair.points=null
    } finally {
      pair.loading=false
      if (currentComparison()===pair && mode==='compare' && pair.atFork && !pair.visit && !signal.aborted) inspector()
    }
  }

  function routeSummary(pair) {
    const {original,branch,divergence,deltas}=pair
    let source=pair.edits.length ? 'Правка · '+pair.edits.join(', ') : 'После «'+node(pair.splitId).label+'»'
    let target=divergence, description
    if (divergence) {
      const {key,from,to}=divergence
      const describe=edge=>from.to===to.to ? outputTitle(node(key),edge.out) : node(edge.to).label
      description=describe(from)+' → '+describe(to)
    } else {
      const same=original.edges.size===branch.edges.size && [...original.edges].every(([e,hits])=>branch.edges.get(e)?.length===hits.length)
      if (same) source+=' · Маршрут совпадает'
      const first=[...deltas.values()].sort((a,b)=>a.original-b.original)[0]
      if (!first) return el('small','compare-tip',source)
      target={key:original.steps[first.original].id,...first}
      description='Δ State · '+first.keys.join(', ')
    }
    const choice=btn('',()=>previewVisit(pair,target),'branch-route')
    const step=original.steps[target.original]
    const label=iterationLabel(step.id,step.iteration)+node(step.id).label
    choice.append(el('small','',source),el('strong','',label+' · '+description),icon('next'))
    choice.title=divergence?'Показать шаг, на котором разошлись маршруты':'Показать первое различие в State'
    return choice
  }

  function comparisonPanel() {
    const pair=currentComparison()
    const {original,branch,visit}=pair
    const left=visit?.original??original.cursor,right=visit?.branch??branch.cursor
    const atFork=pair.atFork && !visit
    const final=!atFork && left===original.steps.length-1 && right===branch.steps.length-1
    const box=el('section','branch-compare')
    const row=el('div','row')
    box.append(row)
    if (final && !visit && pair.splitId) box.append(routeSummary(pair))
    const pickers=el('div','branch-pickers')
    function selectStep(side,record,i,label) {
      const wrap=el('label','',label)
      wrap.style.setProperty('--path-color',branchColors[side][1])
      const pick=el('select')
      const name='Шаг '+(side==='original'?'оригинала':'ветки')
      pick.setAttribute('aria-label',name)
      record.steps.forEach((s,j)=>pick.add(new Option(j+' · '+frameLabel(s,trace.replay.paid,true),j)))
      pick.selectedIndex=i
      pick.title=frameLabel(record.steps[i],trace.replay.paid)
      pick.onchange=()=>{
        // A custom selection pins both visible steps, including the other
        // side of the current preview when only one selector changes.
        original.cursor=left
        branch.cursor=right
        record.cursor=pick.selectedIndex
        selected=record.steps[record.cursor].id
        pair.visit=null
        pair.atFork=false
        edgeIndex=-1
        drawNodes()
        inspector()
        reveal()
        panel.querySelector('select[aria-label="'+name+'"]')?.focus({preventScroll:true})
      }
      wrap.append(pick)
      const current=record.steps[i]
      const owner=current.owner ?? current.id
      if (cyclic.has(owner)) wrap.append(el('small','iteration','Итерация '+current.iteration+' из '+record.nodes.get(owner).length))
      pickers.append(wrap)
    }
    selectStep('original',original,left,'Оригинал')
    selectStep('branch',branch,right,'Ветка')
    if (visit) {
      const label=typeof visit.key!=='string' ? 'Связь · '+node(visit.key.from).label+' → '+node(visit.key.to).label :
        (node(visit.key).kind==='join'?'Слияние · ':'Узел · ')+node(visit.key).label
      const info=el('div','row spread')
      info.append(el('strong','',label),btn('К выбору',()=>{
        pair.visit=null
        edgeIndex=-1
        selected=branch.steps[branch.cursor].id
        drawNodes()
        inspector()
        reveal()
      }))
      box.append(info)
    }
    const before=atFork?pair.points?.[0]:stepValues(original,left)
    const after=atFork?pair.points?.[1]:stepValues(branch,right)
    const changes=el('div','stack branch-rest')
    const complete=[original,branch].every(record=>['completed','rejected'].includes(record.snapshot.status))
    const summary=el('strong','',atFork?'Ручная правка State':final?(complete?'Что изменилось в State':'Последний State'):'Поля выбранных шагов')
    box.append(summary)
    if (before && after) {
      const keys=[...new Set([...before.keys(),...after.keys()])]
      const changed=keys.filter(k=>different(before.get(k),after.get(k)))
      const unknown=keys.filter(k=>!known(before.get(k)) || !known(after.get(k)))
      const fields=[...changed,...unknown]
      if (atFork && !pair.edits.length) {
        const system=new Set(['visits','revision','review','status','route','branches','branch_states'])
        pair.edits=changed.filter(k=>!system.has(k.split(' / ').at(-1)))
      }
      if (atFork) {
        box.append(el('small','compare-tip','Изменено вручную · '+(pair.edits.join(', ')||'поля не записаны')))
      }
      if (!fields.length && keys.length) {
        changes.append(el('small','compare-tip','Доступные значения совпадают.'))
        if (!final) fields.push(...keys)
      } else if (!keys.length) changes.append(el('small','compare-tip','Нет записанных значений для этих шагов.'))
      if (changed.length) summary.append(' ('+changed.length+')')
      if (unknown.length) {
        changes.append(el('small','compare-tip','Для полей со знаком ? нет двух полных значений.'))
      }
      const buttons=el('div','branch-keys')
      const focus=el('div','branch-focus')
      const list=el('div','stack')
      const display=item=>!item?'Нет в записи':item.unset?'Не задано':item.hidden?'Скрыто':item.preview??
        (typeof item.value==='string' && item.value ? item.value : JSON.stringify(item.value,null,2))
      const rows=fields.map(key=>{
        const field=el('section','branch-diff')
        field.dataset.field=key
        field.append(el('strong','',key))
        for (const [side,item] of [['original',before.get(key)],['branch',after.get(key)]]) {
          const label=side==='original'?'Оригинал':'Ветка'
          const line=el('code','',display(item))
          line.style.setProperty('--path-fill',branchColors[side][2])
          line.style.setProperty('--path-color',side==='original'?'#844313':'#095944')
          field.append(el('small','',label+(item?.short||item?.preview?' · сокращено':'')),line)
        }
        return field
      })
      const show=i=>{
        Array.from(buttons.children).forEach((b,j)=>b.setAttribute('aria-pressed',String(i===j)))
        focus.replaceChildren(rows[i])
        list.replaceChildren(...rows.filter((_,j)=>i!==j))
      }
      // Remember the selected result field while inspecting a checkpoint
      // or a node with a different set of recorded fields.
      const selection=final?'resultField':'stepField'
      fields.forEach((key,i)=>buttons.append(btn(key+(unknown.includes(key)?' ?':''),()=>{
        pair[selection]=key
        show(i)
        const aside=$('#inspector')
        const overflow=focus.getBoundingClientRect().bottom-aside.getBoundingClientRect().bottom
        if (overflow>0) aside.scrollTop+=overflow+10
      })))
      if (fields.length) {
        box.append(buttons,focus)
        show(Math.max(0,fields.indexOf(pair[selection])))
        if (fields.length>1)changes.append(list)
      }
    } else box.append(el('small','compare-tip',pair.loading?'Читаю снимки State…':'Снимки недоступны. Повторите выбор точки.'))
    box.append(pickers)
    if (pair.splitId && branch.split>=0) {
      const fork=btn('К точке ветвления',()=>inspectFork(pair))
      fork.disabled=pair.loading||needsTrust()
      fork.setAttribute('aria-pressed',String(!!atFork))
      fork.title='Прочитать два сохранённых снимка без вызова модели'
      row.append(fork)
    }
    const last=btn('К итогам',()=>{
      pair.visit=null
      pair.atFork=false
      edgeIndex=-1
      for(const record of [original,branch])record.cursor=record.steps.length-1
      selected=branch.steps.at(-1).id
      drawNodes()
      inspector()
      reveal()
    })
    last.setAttribute('aria-pressed',String(final))
    row.append(last)
    if(changes.childElementCount)box.append(changes)
    const actions=el('div','row')
    actions.append(btn('К исходной истории',()=>openRecording('original')),btn('К новой ветке',()=>openRecording('branch')))
    const rest=el('div','stack branch-rest')
    rest.append(actions,details('Запуски и обозначения',
      el('small','code','Оригинал · '+original.snapshot.thread_id),
      el('small','code','Ветка · '+branch.snapshot.thread_id),
      el('p','compare-tip','Δ State отмечает блоки, которые записали разные значения. Нажмите на метку, чтобы увидеть, что изменилось. Нажмите ещё раз для следующей итерации. Синим показан общий путь, пунктиром обозначено условие. На отдельных шагах доступны только записанные поля.')))
    box.append(rest)
    panel.append(box)
  }

  function showDelta(parent, step, title) {
    const n=node(step.id)
    const header=title ?? ('State · '+laneLabel(step)+iterationLabel(step.id, step.iteration)+(n?.label??step.id))
    const delta=step.state_inputs ? {reads:step.state_inputs} : step.state_delta
    const box=stateChanges({el,node:n,flow,step:{...step,state_delta:delta},title:header})
    if(box)parent.append(box)
  }
  function stepper(snapshot = live, position = index, paid = false) {
    const steps = trace?.replay?.steps ?? frames(snapshot)
    const frame = steps[position]
    const before = frame.input ?? steps[position - 1]
    const box = el('div', 'stack step')
    const pick = i => {
      const active = shadow.activeElement
      seekReplay(i)
      // Re-rendering a step replaces the controls. Keep keyboard navigation
      // on the corresponding control, or on the picker at a boundary.
      if (box.contains(active)) {
        const control=panel.querySelector('.step [data-control="'+active.dataset.control+'"]:not(:disabled)') ?? panel.querySelector('.step select')
        control?.focus({preventScroll:true})
      }
    }
    const back = btn('Предыдущий шаг', () => pick(position - 1), 'compact')
    const next = btn('Следующий шаг', () => pick(position + 1), 'compact')
    back.disabled = position === 0
    next.disabled = position === steps.length - 1
    back.dataset.control = 'back'
    next.dataset.control = 'next'
    const row = el('div', 'row')
    row.append(back, next)
    const history = el('select')
    history.dataset.control = 'history'
    history.setAttribute('aria-label', 'Шаг графа')
    steps.forEach((s, i) => {
      history.add(new Option(i + ' · ' + frameLabel(s, paid), i))
    })
    history.value = String(position)
    history.onchange = () => pick(Number(history.value))
    const caption = el('div','row spread step-caption')
    const owner=frame.owner ?? frame.id
    caption.append(el('strong','','Шаг '+position+' из '+(steps.length - 1)+' · '+(node(frame.id)?.label??frame.id)))
    if(cyclic.has(owner)) {
      const count=steps.filter(s=>!s.owner && s.id===owner).length
      caption.append(el('span','iteration','Итерация '+frame.iteration+' из '+count))
    }
    box.append(caption)
    const state = el('div', 'stack state')
    const display = step => (step.text || '—') + (step.truncated ? '…' : '')
    const final = frame.kind==='end'
    if (frame.owner) {
      state.append(el('strong', '', 'Внутри «' + (node(frame.owner)?.label ?? frame.owner) + '»' + (frame.stage ? ' · ' + frame.stage : '')), el('p', 'result', frame.result || 'Вызов модели'))
    } else if (frame.kind==='start') {
      state.append(el('strong','','Вопрос'),el('p','result',snapshot.question))
    } else if(frame.status!=='waiting') {
      const answer=el('p','result',display(frame))
      if(paid && position===steps.length-1) answer.id='deepAnswer'
      state.append(el('strong','',final?'Итоговый ответ':'Результат шага'),answer)
    }
    if(frame.review?.edited)state.append(el('p','pill','Ответ отредактирован · версия '+frame.revision))
    if(frame.review?.comment)state.append(el('p','review-note','Комментарий для агента\n'+frame.review.comment))
    const branch = branchName(frame)
    if (branch && (frame.kind === 'router' || frame.out !== 'exhausted')) state.append(el('p', 'pill', 'Выбрана ветка «' + branch + '»'))
    if (frame.reason === 'iteration_limit') {
      const target = node(flow.edges.find(e => e.from === frame.id && e.out === frame.out)?.to)
      state.append(el('p', 'note caution', 'Переход к «' + (target?.label ?? 'следующему блоку') + '» остановлен. Лимит посещений — ' + limit() + '.'))
    }
    if(state.childElementCount) box.append(state)
    box.append(history,row)
    if(snapshot.state_truncated) box.append(el('small','','В длинном запуске показаны только последние изменения полей.'))
    if (frame.state_delta) showDelta(box,frame,'Что изменилось в State · '+frameLabel(frame,paid))
    else if (frame.kind==='end' || frame.status==='waiting') {
      // The final marker and a pending review have no writes of their own.
      // Never show a sibling's latest writes as this branch's input.
      const last = steps.slice(0,position).findLast(s=>s.state_delta && laneName(s)===laneName(frame))
      if (last) showDelta(box,last,'Что изменилось в State · '+frameLabel(last,paid))
    } else if (before && !frame.owner && before.text !== frame.text) {
      box.append(el('small','','text до шага'),el('p','result',display(before)))
    }
    if (cyclic.size) {
      // Jump directly to a visit without stepping through all model/tool calls.
      const visits = el('select')
      visits.dataset.control = 'iterations'
      visits.setAttribute('aria-label', 'Итерации блоков')
      visits.add(new Option('Перейти к итерации…', ''))
      const groups = new Map()
      steps.forEach((s, i) => {
        if (s.owner || !cyclic.has(s.id)) return
        if (!groups.has(s.id)) {
          const group = el('optgroup')
          group.label = node(s.id)?.label ?? s.id
          groups.set(s.id, group)
          visits.append(group)
        }
        const branch = branchName(s)
        groups.get(s.id).append(new Option(iterationLabel(s.id,s.iteration) + (node(s.id)?.label ?? s.id) + (branch ? ' → ' + branch : ''), i))
        if (s.id===owner && s.iteration===frame.iteration) visits.value=String(i)
      })
      if (groups.size) {
        visits.onchange = () => { if (visits.value) pick(Number(visits.value)) }
        box.append(visits)
      }
    }
    if ((cyclic.size || parallelGroups.size) && ['completed','rejected','exhausted'].includes(snapshot.status)) {
      const play = btn('Показать ход по шагам', toggleReplay, 'compact', 'play')
      play.id = 'historyPlay'
      play.hidden = replayTimer !== null
      play.title = 'Просмотр записи без повторных вызовов модели'
      box.append(play)
    }
    if (trace.group) {
      const monitor=el('section','branch-monitor')
      branchMonitor(monitor,pick,frame)
      box.append(monitor)
    }
    if (!position && !paid && !debugging) {
      const field = el('label', '', 'Новый вопрос')
      const input = el('textarea')
      input.rows = 3
      input.maxLength = 512
      input.value = snapshot.question
      field.append(input)
      const fork = runButton('Создать ветку', () => {
        if (!input.value.trim()) return notify('Введите новый вопрос.')
        execute('fork', { parent_id: snapshot.thread_id, question: input.value })
      }, 'primary')
      box.append(field, el('small', '', 'Ответ на другой вопрос сохранится в отдельном потоке. Исходный запуск останется без изменений.'), fork)
    }
    const info = el('div','stack')
    if (frame.revision != null) info.append(el('small', 'code', 'revision · ' + frame.revision))
    if (frame.status) info.append(el('small', 'code', 'status · ' + frame.status))
    if (frame.kind!=='start') info.append(el('small','code','question'),el('p', 'result', snapshot.question))
    if (frame.kind!=='start' && !final) info.append(el('small','code','text'),el('p','result',display(frame)))
    box.append(details('Данные шага',info))
    box.append(btn('Python для этого блока', () => { mode = 'python'; render() }))
    return box
  }

  function labForm() {
    const form = el('div', 'stack')
    const label = el('label', '', 'Вопрос')
    const question = el('textarea')
    question.maxLength = 512
    question.rows = 3
    question.value = labQuestion
    question.oninput = () => { labQuestion = question.value }
    label.append(question)
    const name = el('label', '', 'ID потока Lab')
    const id = el('input')
    id.value = labID
    id.maxLength = 128
    id.oninput = () => { labID = id.value }
    name.append(id)
    form.append(label, name, runButton(debugging ? 'Начать отладку' : 'Начать в Python', () => execute('start', { question: labQuestion }), 'primary', 'play'))
    if (threads.length) {
      const saved = el('select')
      saved.setAttribute('aria-label', 'Сохранённые потоки схемы')
      saved.add(new Option('Выберите сохранённый поток', ''))
      for (const thread of threads) saved.add(new Option(thread, thread))
      saved.onchange = () => { if (saved.value) id.value = labID = saved.value }
      form.append(saved)
    }
    form.append(runButton('Открыть поток', () => execute('status')))
    return form
  }

  function chooseReview(id) {
    revealInspector()
    if (busy) return
    pending = gesture = null
    if (standalone) {
      if (!trace.reviews.has(id)) return
      selected = id
      render()
      $('#inspector').scrollTop=$('#inspector').scrollHeight
    } else {
      const paid = mode==='deepseek'
      const snapshot = paid ? deep.result : live
      if (snapshot?.status!=='waiting' || (paid ? deep.uncertain : labStopped)) return
      const position = frames(snapshot).findIndex(s=>s.id===id && s.status==='waiting')
      if (position<0) return
      if (paid) deep.position=position
      else index=position
      highlight(snapshot,position)
      render()
    }
    reveal()
  }

  function reviewKey(pause,paid) {
    return JSON.stringify([paid?'deepseek':'lab', paid?deep.thread:labID, pause.interrupt_id, pause.revision])
  }

  function reviewPanel(requests, id, decide, paid=false) {
    const current=requests.find(p=>p.node_id===id)
    if (!current) {
      panel.append(btn('К согласованию',()=>chooseReview(requests[0].node_id)))
      return
    }
    const box=el('section','review')
    const label=el('label','',requests.length>1 ? 'Ожидают решения · '+requests.length : 'На согласовании')
    const title=p=>laneLabel(p)+iterationLabel(p.node_id,p.iteration)+node(p.node_id).label
    if (requests.length>1) {
      const picker=el('select')
      picker.setAttribute('aria-label','Выбор согласования')
      for (const p of requests) picker.add(new Option(title(p),p.node_id))
      picker.value=id
      picker.onchange=()=>chooseReview(picker.value)
      label.append(picker)
    } else label.textContent=title(current)
    box.append(label,el('strong','',current.prompt))
    const key=reviewKey(current,paid)
    const original=current.draft ?? current.text
    const form=reviewDrafts.get(key) ?? {editing:false,revising:false,text:original,comment:''}
    const target=node(revisionEdge(id)?.to)
    const canReturn=target && current.can_revise
    const atLimit=canReturn && (trace.visits.get(target.id) >= limit() || current.iteration >= limit())
    const locked=needsTrust() || (paid && (!deep.key || !deep.ready || deep.uncertain))
    const primary=paid?'paid':'primary'
    const body=el('div','stack')
    box.append(body)
    panel.append(box)

    function drawForm(focus) {
      body.replaceChildren()
      const edit=btn('Изменить ответ',()=>{
        form.editing=true
        reviewDrafts.set(key,form)
        drawForm('text')
      },'review-edit')
      const reset=btn('Отмена',()=>{
        reviewDrafts.delete(key)
        Object.assign(form,{editing:false,revising:false,text:original,comment:''})
        drawForm()
      },'flat review-cancel')
      const field=(name,title,placeholder,rows)=>{
        const wrap=el('label','',title), input=el('textarea')
        input.value=form[name]
        input.placeholder=placeholder
        input.rows=rows
        input.oninput=()=>{
          form[name]=input.value
          validate()
        }
        wrap.append(input)
        body.append(wrap)
        return input
      }
      let text,comment
      if(form.editing){
        text=field('text','Текст ответа','Введите исправленный ответ',5)
        body.append(details('Исходный ответ',el('p','result',original)))
      }else{
        const answer=el('p','result',original)
        if(paid)answer.id='deepAnswer'
        body.append(answer)
      }
      const meta=el('div','review-meta')
      if(current.revision!=null)meta.append(el('small','','Версия черновика · '+current.revision))
      if(form.editing || form.revising)meta.append(reset)
      if(meta.childElementCount)body.append(meta)
      if(form.revising){
        comment=field('comment','Комментарий для агента','Что изменить в ответе?',3)
        body.append(el('small','','Получатель · '+target.label+' · следующий проход '+((trace.visits.get(target.id)??0)+1)+' из '+limit()))
      }
      const warning=el('small','review-warning')
      warning.setAttribute('role','alert')
      body.append(warning)
      function validate(){
        const valid=(value,max)=>value.trim() && !value.includes('\0') && [...value].length<=max
        const msg=!valid(form.text,65536)?'Введите ответ до 65 536 символов.'
          : form.revising && !valid(form.comment,2000)?'Введите комментарий до 2 000 символов.':''
        warning.textContent=msg
        warning.hidden=!msg
        submit.disabled=locked || !!msg || (form.revising && atLimit)
      }
      const submit=btn(form.revising?'Отправить на доработку':form.editing?'Одобрить правки':'Одобрить',()=>{
        const fields={}
        if(form.editing && form.text!==original)fields.edited_text=form.text
        if(form.revising)fields.comment=form.comment
        decide(form.revising?'revise':'approve',current,fields)
      },primary)
      if(form.editing || form.revising){
        if(!form.editing && current.can_edit)body.append(edit)
        body.append(submit)
      }else{
        const row=el('div','row')
        const reject=btn('Отклонить',()=>decide('reject',current,{}))
        reject.disabled=locked
        row.append(submit,reject)
        body.append(row)
        if(current.can_edit)body.append(edit)
        else if(!standalone)body.append(el('small','','Для правок обновите graph.py и runtime.py и начните новый запуск.'))
      }
      if(canReturn && !form.revising){
        const revise=btn('На доработку',()=>{
          form.revising=true
          reviewDrafts.set(key,form)
          drawForm('comment')
        },'review-revise')
        revise.disabled=!!atLimit
        revise.title='Вернуть с комментарием · '+target.label
        body.append(revise)
        if(atLimit)body.append(el('small','','Достигнут лимит итераций. Можно исправить ответ вручную.'))
      }else if(!target && current.can_edit && !form.editing){
        body.append(el('small','','Для возврата агенту подключите выход «Доработка» в свойствах блока перед запуском.'))
      }
      validate()
      if(focus)(focus==='text'?text:comment).focus()
    }
    drawForm()
  }

  function runStatus(snapshot) {
    const status = el('div','run-status')
    status.dataset.status = snapshot.status
    status.setAttribute('role','status')
    const symbol = {completed:'check', waiting:'approval', paused:'pause'}[snapshot.status] ?? 'warning'
    status.append(icon(symbol),el('strong','',runLabel(snapshot)))
    const heading=panel.querySelector('.title')
    if (heading) heading.append(status)
    else panel.append(status)
    // A rejection may change a single lane while the graph itself succeeds.
    // Identify each decision from its recorded output, never from the text.
    const rejections=snapshot.trace.filter(step=>step.kind==='approval' && step.out==='reject')
    for (const step of rejections) {
      const approval=node(step.id)
      const label=laneLabel(step)+iterationLabel(step.id,step.iteration)+(approval?.label ?? step.id)
      const prefix=snapshot.status==='rejected'?'':'Отклонено · '
      panel.append(el('p','note caution run-decision',prefix+label+(approval?.config.prompt?' · «'+approval.config.prompt+'»':'')))
    }
  }

  function labPanel() {
    if (issues.length) return showProblems()
    if (debugging) debug.heading(false)
    else heading('LangGraph Lab')
    showFailure()
    if (!live && !labStopped) {
      if (!runSource()) return
      if (debugging) {
        explain('Lab · тестовая модель без ключа. Запуск остановится перед первым блоком. «Шаг» выполнит один такт, «Продолжить» — до следующей точки.')
        debug.points()
      } else explain('Lab запускает граф в Python с тестовой моделью без передачи ключа API. Вопрос и шаги сохраняются локально.')
      if (pythonReady === false) {
        panel.append(el('p', 'note caution', 'Для запуска укажите AI_INFRA_LAB_PYTHON с установленными зависимостями LangChain и LangGraph. Перезапустите рабочую панель.'))
      }
      panel.append(labForm())
      if (labEvents.length) panel.append(details('Журнал событий', eventLog()))
      return
    }
    const settings=runSettings(labID,false)
    if (!settings) return
    if (labStopped) panel.append(el('strong','','Остановлено'))
    else runStatus(live)
    if (labStopped) {
      explain('Обновите состояние, чтобы проверить последнюю контрольную точку.')
    } else if (live.status === 'waiting') {
      const frame=frames()[index]
      reviewPanel(live.approvals ?? [live], frame.status==='waiting' ? frame.id : null,
        (decision,pause,fields)=>execute('resume',{decision,revision:pause.revision,interrupt_id:pause.interrupt_id,...fields}))
    } else if (live.status === 'unfinished') {
      panel.append(runButton('Возобновить', () => execute('recover'), 'primary'))
    }
    if (!labStopped) {
      if (debugging) debugPanel(live, false)
      else panel.append(stepper())
    }
    panel.append(settings)
    if (labEvents.length) panel.append(details('Журнал событий', eventLog()))
    if (parentRun && !labStopped) {
      const pair = details('Сравнить ветки',
        el('small', '', 'Исходный поток · ' + parentRun.id),
        el('p', '', parentRun.question), el('p', 'result', parentRun.text || '—'),
        el('small', '', 'Новая ветка · ' + live.thread_id),
        el('p', '', live.question), el('p', 'result', live.text || '—'))
      pair.open = true
      panel.append(pair)
    }
    panel.append(runButton('Обновить состояние', () => execute('status')))
    panel.append(btn('Другой запуск', () => {
      parentRun = live = trace = null
      labEvents = []
      labStopped = false
      labID = newID()
      openRun()
    }))
  }

  // Paid execution has its own thread picker, history and confirmation path.
  // Nothing in the builder or Lab can start a paid call on mounting or reload.
  function freshDeep() {
    return {
      thread: 'ds-' + newID().slice(4), question: '', threads: [], key: null, ready: false,
      result: null, position: 0, events: [], uncertain: false, stopped: false,
    }
  }

  function unsupported() {
    return flow.nodes.filter(n => n.kind === 'model' &&
      (n.config.provider !== 'deepseek' || !['deepseek-flash','deepseek-v4-pro'].includes(n.config.model)))
  }

  function openDeep() {
    if (busy || standalone) return
    mode = 'deepseek'
    if (debugging) debugProvider = mode
    pending = gesture = trace = null
    failure = ''
    setPalette(false)
    if (deep.result) highlight(deep.result, deep.position)
    if (issues.length || unsupported().length || !flow.nodes.some(n => n.kind === 'model')) return render()
    runStream({ action: 'threads' })
  }

  // Show the existing owner-only form in the same module. Never copy or read
  // its secret input. Submitting and saving credentials stays a separate act.
  function keyForm() {
    const host = container.getRootNode().host?.parentElement
    const title = [...host?.querySelectorAll('h2,h3') ?? []].find(item => item.textContent.trim() === 'DeepSeek API key')
    const form = title?.closest('form') ?? title?.closest('section')?.querySelector('form')
    if (!form) return notify('Откройте карточку DeepSeek API key под редактором.')
    const name = form.elements.namedItem('name') ?? form.querySelector('input[type="text"]')
    if (name && !name.value) {
      // The Harness uses controlled React fields, the Workbench native ones.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(name, flow.name)
      name.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const more = form.closest('details')
    if (more) more.open = true
    form.scrollIntoView({ block: 'center' })
    name?.focus({ preventScroll: true })
  }

  function keySource(data) {
    if (!data?.configured) return null
    return data.source === 'default' ? 'default' : 'agent'
  }

  function deepKeyStatus(source) {
    const info = el('div', 'stack')
    const [label, hint] = source === 'default'
      ? ['Общий ключ подключён', 'Ключ текущего пользователя ОС. Модель задана в схеме.']
      : source === 'agent'
        ? ['Ключ сохранён', 'Используется ключ агента «' + flow.name + '». Он имеет приоритет над общим.']
        : ['Ключ не найден', 'Сохранённый ключ недоступен. Настройте общий ключ или сохраните отдельный для «' + flow.name + '».']
    info.append(el('strong', source ? 'deep-key' : 'deep-key missing', label), el('small', '', hint))
    return info
  }

  function keyButtons(check) {
    const row = el('div', 'row key-buttons')
    if (openDefaultKey) row.append(btn('Настроить общий ключ', () => openDefaultKey()))
    row.append(btn('Ключ для этого агента', keyForm), check)
    return row
  }

  function deepSettings(compact=false) {
    const models = [...new Set(flow.nodes.filter(n => n.kind === 'model').map(n => n.config.model))]
    const info = el('div', 'stack')
    info.append(el('small', 'code', flow.name + ' · ' + models.join(', ')))
    info.append(deepKeyStatus(deep.key), keyButtons(btn('Проверить ключ', openDeep)))
    if (!deep.ready) info.append(el('p', 'note caution', 'Проверьте окружение Python с поддержкой DeepSeek и перезапустите панель.'))
    panel.append(compact && deep.key && deep.ready ? details('Модель и ключ DeepSeek', info) : info)
  }

  function billing(resuming=false) {
    if (resuming) return el('p','note billing','Продолжится выбранная ветка. Вызовы DeepSeek платные. Модель может получить вопрос и данные предыдущих шагов.')
    const parallel = parallelGroups.size ? ' Выполняются все параллельные ветки. Вызовы каждой модели оплачиваются, даже если для ответа выбран один результат.' : ''
    const loop = flow.nodes.some(n => cyclic.has(n.id) && agentKind(n.kind))
      ? ' Каждый агент в цикле может запуститься до ' + limit() + ' раз. Вызовы каждой итерации оплачиваются отдельно.' : ''
    return el('p', 'note billing', 'Запросы к DeepSeek платные.' + parallel + loop + ' Провайдер получит вопрос, инструкции, промежуточный текст и данные инструментов. Повторы и продолжение могут повлечь новые списания. История сохраняется локально.')
  }

  function deepForm() {
    const fields = el('div','stack')
    const question = el('textarea')
    question.maxLength = 512
    question.rows = 3
    question.placeholder = 'Например, какие часы работы магазина?'
    question.value = deep.question
    const label = el('label', '', 'Вопрос для DeepSeek')
    label.append(question)
    const thread = el('input')
    thread.maxLength = 128
    thread.value = deep.thread
    const name = el('label', '', 'ID потока DeepSeek')
    name.append(thread)
    const start = btn(debugging ? 'Начать отладку с DeepSeek' : 'Запустить с оплатой', () => runDeep('start'), 'paid', 'play')
    const sync = () => {
      deep.thread = thread.value.trim()
      deep.question = question.value
      start.disabled = needsTrust() || !deep.key || !deep.ready || !deep.question.trim() || !deep.thread || deep.threads.includes(deep.thread)
    }
    thread.oninput = question.oninput = sync
    sync()
    fields.append(label, name, billing(), start)
    if (deep.threads.length) {
      const picker = el('select')
      picker.setAttribute('aria-label', 'Потоки DeepSeek')
      picker.add(new Option('Сохранённые потоки DeepSeek', ''))
      for (const id of deep.threads) picker.add(new Option(id, id))
      picker.onchange = () => {
        thread.value = picker.value || freshDeep().thread
        sync()
      }
      fields.append(picker)
    }
    fields.append(runButton('Открыть поток', () => runDeep('status')))
    panel.append(fields)
  }

  function debugPanel(snapshot, paid) {
    const locked = needsTrust() || paid && (!deep.ready || !deep.key || deep.uncertain)
    if (['completed','rejected','exhausted'].includes(snapshot.status)) {
      panel.append(stepper(snapshot, paid ? deep.position : index, paid))
    }
    if (snapshot.status === 'paused' && paid) deepSettings(true)
    debug.inspect(snapshot, paid, locked)
    if (snapshot.status === 'paused') {
      const current = snapshot.debug.next[0]
      if (current) panel.append(btn('Python следующего блока', () => {
        selected = current
        mode = 'python'
        render()
      }, 'compact', 'code'))
      debug.points()
    }
    if (snapshot.trace.length) {
      if (['paused','waiting'].includes(snapshot.status)) {
        const recent=snapshot.trace.findLast(s=>s.state_delta)
        if (recent) showDelta(panel,recent)
      }
      const rows = el('div', 'stack')
      for (const step of snapshot.trace.slice(-40)) {
        const path = laneLabel(step) + iterationLabel(step.id, step.iteration) + (node(step.id)?.label ?? step.id)
        const choice = branchName(step)
        if (step.state_delta) showDelta(rows,step,choice ? path + ' → ' + choice : path)
        else rows.append(el('small', '', choice ? path + ' → ' + choice : path))
      }
      panel.append(details('Выполненные блоки · ' + snapshot.trace.length, rows))
    }
  }

  const runLabels = { paused:'Пауза', waiting: 'Нужно решение', completed: 'Завершено', rejected: 'Отклонено', unfinished: 'Выполнение прервано', exhausted: 'Достигнут лимит модели' }
  const runLabel = result => result.reason === 'iteration_limit' || result.trace?.at(-1)?.reason === 'iteration_limit'
    ? 'Достигнут лимит итераций' : runLabels[result.status] ?? result.status

  function deepPanel() {
    if (issues.length) return showProblems()
    if (debugging) debug.heading(true)
    else heading('DeepSeek · реальный запуск')
    if (!flow.nodes.some(n => n.kind === 'model')) {
      explain('На схеме нет модели. Для проверки функций Python запустите граф в Lab. Для вызова DeepSeek добавьте агента и подключите модель.')
      panel.append(btn('Перейти в Lab', openRun, 'primary', 'play'))
      return
    }
    const bad = unsupported()
    if (bad.length) {
      explain('Подключите ко всем агентам DeepSeek. Допустимые модели — deepseek-flash и deepseek-v4-pro.')
      for (const n of bad) panel.append(btn('Изменить «' + n.label + '»', () => {
        mode = 'props'
        selected = n.id
        render()
        reveal()
      }))
      return
    }
    showFailure()
    const result = deep.result
    if (!result && !deep.uncertain) {
      if (!runSource()) return
      if (debugging) {
        explain('Граф остановится перед первым блоком. Изменённые значения State могут попасть в запрос к модели.')
        debug.points()
      }
      deepSettings()
      deepForm()
      return
    }
    const settings=runSettings(deep.thread,true)
    if (!settings) return
    if (deep.uncertain) {
      panel.append(el('strong','',deep.stopped ? 'Остановлено' : 'Проверьте состояние'),
        el('p','note caution','Выполненные запросы могут быть оплачены. Обновите состояние потока через секунду. Если он не успел сохраниться, выберите другой запуск.'))
    } else {
      runStatus(result)
      if (result.status === 'waiting' || result.status === 'unfinished') {
        const branchReview = !!result.approvals?.length
        deepSettings(true)
        panel.append(billing(branchReview))
        if (result.status === 'waiting') {
          const frame=frames(result)[deep.position]
          reviewPanel(result.approvals ?? [result], frame.status==='waiting' ? frame.id : null,
            (decision,pause,fields)=>runDeep('resume',decision,pause,fields),true)
        } else {
          const recover = btn('Возобновить', () => runDeep('recover'), 'paid')
          recover.disabled = needsTrust() || !deep.key || !deep.ready
          panel.append(recover)
        }
      }
      if (debugging) debugPanel(result, true)
      else panel.append(stepper(result, deep.position, true))
    }
    panel.append(settings)
    if (deep.events.length) panel.append(details('Журнал событий', eventLog()))
    panel.append(runButton('Обновить состояние', () => runDeep('status')), btn('Другой запуск', () => {
      deep = freshDeep()
      openDeep()
    }))
  }

  function events() {
    return mode === 'run' ? labEvents : deep.events
  }

  function eventLog() {
    const list = el('ol','events')
    list.id = 'streamEvents'
    list.setAttribute('role','log')
    for (const item of events()) list.append(eventItem(item))
    return list
  }

  function eventItem({ label, text }) {
    const item = el('li', '', label)
    if (text) item.append(el('small','',text))
    return item
  }

  function logEvent(label, text) {
    const event = { label, text }
    const history = events()
    history.push(event)
    const log = $('#streamEvents')
    log?.append(eventItem(event))
    if (history.length > 300) {
      history.shift()
      log?.firstElementChild?.remove()
    }
    if (log) log.scrollTop = log.scrollHeight
  }

  function callLabel(call) {
    const n = node(call.id)
    const name = call.kind === 'model'
      ? (mode === 'run' ? 'Тестовая модель · ' + (n?.label || call.id) : 'Модель · ' + (n?.config.model || call.id))
      : 'Инструмент · ' + (n ? n.label + ' (' + n.config.name + ')' : call.id)
    return call.stage ? name + ' · ' + call.stage : name
  }

  function callPreview(call) {
    const text = call.text ?? ''
    return text.slice(0,128) + (call.truncated || text.length > 128 ? '…' : '')
  }

  // The token buffer is local to this invocation. Parallel branches may emit
  // interleaved chunks from the same model, so stage is part of the call key.
  function streamPanel(thread) {
    const monitor=el('section','branch-monitor')
    const values=el('section','state-monitor')
    values.setAttribute('aria-label','State в реальном времени')
    values.setAttribute('aria-live','polite')
    const watch=step=>{
      // Keep other active branches visible when a sibling starts or finishes.
      for (const card of values.children) if (card.dataset.nodeId===step.id) {card.remove();break}
      const row=el('div')
      showDelta(row,step)
      if (row.firstChild) values.prepend(row.firstChild)
      while (values.childElementCount>12) values.lastChild.remove()
    }
    branchMonitor(monitor)
    const stage = el('strong','', 'Ожидаю первый шаг…')
    stage.id = 'streamStage'
    stage.setAttribute('role','status')
    const output = el('div')
    output.id = 'streamText'
    const stop = btn('Остановить', () => {
      stop.disabled = true
      streamController?.abort()
    }, 'stop')
    const row = el('div','row spread')
    row.append(el('strong', 'hero', mode === 'run' ? 'LangGraph Lab' : 'DeepSeek'), stop)
    panel.replaceChildren(row, el('small','code',sourceLabel() + '\n' + thread), stage, values, monitor, output, el('h3','','Журнал событий'), eventLog())
    $('#inspector').scrollTop = 0
    editor.scrollIntoView({ block: 'nearest' })
    const chunks = new Map()
    const calls = new Map()
    const titlesByID = id => node(id)?.label ?? id
    const visit = event => laneLabel(event) + iterationLabel(event.node_id ?? event.id, event.iteration ?? trace.visits.get(event.node_id ?? event.id))
    const addText = (key, event, text) => {
      if (!chunks.has(key)) {
        const label = el('small','', visit(event) + [titlesByID(event.node_id), event.stage].filter(Boolean).join(' · '))
        const body = el('p')
        const content = document.createTextNode('')
        body.append(content)
        output.append(label, body)
        chunks.set(key, content)
        while (output.childElementCount > 24) {
          output.firstElementChild.remove()
          output.firstElementChild.remove()
        }
      }
      const target = chunks.get(key)
      if (target.length < 65536) target.appendData(text.slice(0,65536-target.length))
      output.scrollTop = output.scrollHeight
    }
    return event => {
      const key = JSON.stringify([event.fork,event.branch,event.node_id, event.id, event.iteration, event.stage])
      if (event.type === 'token') {
        if (event.text) addText(key, event, event.text)
        return
      }
      if (event.type === 'node_start') {
        trace.updates.set(event.id,event)
        if (event.state_inputs) watch(event)
        selected = event.id
        trace.reviews.delete(event.id)
        const count = event.iteration ?? (trace.visits.get(event.id) ?? 0) + 1
        trace.visits.set(event.id, count)
        if (event.kind==='fork') startGroup(event)
        if (event.fork || event.branch) markLane(event,true)
        if (event.branch) trace.activeNodes.add(event.id)
        stage.textContent = visit(event) + 'Шаг · ' + titlesByID(event.id)
        logEvent(stage.textContent)
      } else if (event.type === 'branch_wait') {
        recordFrame(waitingFrame(event))
        stage.textContent = laneLabel(event) + 'Нужно решение · ' + titlesByID(event.node_id)
        logEvent(stage.textContent, event.prompt)
      } else if (event.type === 'node_end') {
        const frame = event.frame
        if (frame.state_delta) watch(frame)
        trace.activeNodes.delete(frame.id)
        recordFrame(frame)
        selected = frame.id
        if (frame.branch && trace.activeNodes.size) {
          selected = trace.activeNodes.values().next().value
          stage.textContent = laneLabel({branch:trace.lanes.get(selected)}) + 'В работе · ' + titlesByID(selected)
        }
        const detail=[branchName(frame),frame.review?.edited?'Ответ отредактирован':'',frame.review?.comment].filter(Boolean).join(' · ')
        logEvent(visit(frame) + 'Выполнено · ' + titlesByID(frame.id), detail || callPreview(frame))
      } else if (event.type === 'call_start' || event.type === 'call_end') {
        selected = event.node_id
        const title = visit(event) + callLabel(event)
        stage.textContent = title
        if (event.type === 'call_start') {
          follow(flow.edges.find(e => e.from === event.id && e.in === event.kind && e.to === event.node_id))
          calls.set(key,event)
          chunks.delete(key)
          logEvent(title)
        } else {
          // A model call may only request tools. Its summary ("lookup", etc.)
          // belongs in the journal. Only actual tokens enter the answer pane.
          chunks.delete(key)
          calls.delete(key)
          trace.visited.add(event.id)
          logEvent('Готово · ' + title, callPreview(event))
        }
        activeCalls = new Set([...calls.values()].map(call=>call.id))
      } else return
      if (trace.group) {
        trace.activeEdges.clear()
        for (const e of flow.edges) {
          if (e.in==='flow' && trace.activeNodes.has(e.to) && trace.arrivals.get(e.to)===e) trace.activeEdges.add(e)
          if (e.in!=='flow' && [...calls.values()].some(c=>c.id===e.from && c.node_id===e.to)) trace.activeEdges.add(e)
        }
        branchMonitor(monitor)
      }
      drawNodes()
      if (following) followStep()
      else if (!manualViewport && !gesture) reveal(undefined,true)
    }
  }

  // Chunk boundaries can split both UTF-8 characters and JSON lines. Never
  // replay a provider call on a transport error. A status read is always free.
  async function readStream(response, onEvent) {
    if (!response.ok || !response.body) {
      const data = await response.json()
      return { type: 'error', code: data.code, error: data.error }
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const drafts = new Map()
    let buffer = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        buffer += decoder.decode(value, { stream: !done })
        const lines = buffer.split('\n')
        buffer = done ? '' : lines.pop()
        if (buffer.length > 8 * 1024 * 1024) throw Error()
        for (const line of lines) {
          if (!line.trim()) continue
          const event = JSON.parse(line)
          if (event.type === 'approval_draft') {
            drafts.set(event.interrupt_id,event.draft)
            continue
          }
          if (event.type === 'result') {
            for (const p of event.data.approvals ?? []) {
              if (p.draft==null) p.text=p.draft=drafts.get(p.interrupt_id)
              if (typeof p.draft!=='string') throw Error('Incomplete approval')
            }
            return event
          }
          if (event.type === 'error') return event
          onEvent?.(event)
        }
        if (done) throw Error()
      }
    } finally {
      reader.releaseLock()
    }
  }

  function setStreamLock(active) {
    editor.classList.toggle('streaming', active)
    $('#toggle').disabled = active
    // Keep pan and zoom available while locking every diagram edit.
    for (const selector of ['header','#syncBar','#cycleBar','#palette','#world','#status','#tabs']) $(selector).inert = active
    gesture = null
    if (active) {
      $('#status').textContent = (mode === 'run' ? 'Lab' : 'DeepSeek') + ' · запуск'
      if (!following) fit()
    }
  }

  function runDeep(action, decision, pause, fields) {
    if (mode !== 'deepseek' || unsupported().length) return
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(deep.thread)) return notify('Укажите ID латиницей или цифрами. Также допустимы точки, дефисы и подчёркивания.')
    const inputs = { action, thread_id: deep.thread }
    if (action !== 'status') {
      if (!deep.ready || !deep.key || deep.uncertain) return
      if (action === 'start') {
        if (deep.result || !deep.question.trim() || deep.threads.includes(deep.thread)) return
        inputs.question = deep.question
      } else if (action === 'resume') {
        if (deep.result?.status !== 'waiting') return
        inputs.interrupt_id = pause.interrupt_id
        inputs.revision = pause.revision
        inputs.decision = decision
        Object.assign(inputs,fields)
      } else if (deep.result?.status !== 'unfinished') return
      inputs.confirmed = true
    }
    runStream(inputs)
  }

  function blockProject(message) {
    resetRuns()
    project = trustedRevision = null
    failure = message
  }

  async function inspectProject(requestSignal) {
    if (usesPython()) canvasOnly = false
    if (canvasOnly) return true
    if (!await sync.flush()) {
      blockProject('Проверьте синхронизацию схемы с проектом перед запуском.')
      return false
    }
    const response = await request('flow-project', { spec: flow }, requestSignal)
    const { data, error } = await response.json()
    if (!response.ok || typeof data?.available !== 'boolean' || (data.available &&
      (!/^[a-f0-9]{64}$/.test(data.revision) || !Array.isArray(data.changed_files)))) {
      blockProject(error || 'Не удалось проверить файлы проекта.')
      return false
    }
    if (usesPython() && !data.available) {
      blockProject('Папка с кодом проекта недоступна.')
      return false
    }
    if (project?.available && !data.available) {
      blockProject('Папка проекта больше недоступна. Проверьте файлы или выберите встроенный код.')
      return false
    }
    if (deep.uncertain && deep.source !== data.revision) {
      resetRuns()
      trustedRevision = null
      failure = 'Прерванный поток DeepSeek относится к другой версии кода. Для продолжения верните прежние файлы.'
    } else if (project && project.revision !== data.revision) {
      resetRuns()
      trustedRevision = null
    }
    project = data
    return true
  }

  function acceptResult(action, result, reviewNode) {
    const paid=mode==='deepseek'
    // Keep the selected branch in view when several reviews are pending.
    // A resubmission returns to the same node with a fresh interrupt ID.
    const steps = frames(result)
    const pending = steps.findIndex(step => step.status === 'waiting' && step.id === reviewNode)
    const position = pending < 0 ? steps.length - 1 : pending
    const keep=new Set((result.status==='waiting'?result.approvals??[result]:[]).map(p=>reviewKey(p,paid)))
    for(const key of reviewDrafts.keys()){
      if(JSON.parse(key)[0]===(paid?'deepseek':'lab') && !keep.has(key))reviewDrafts.delete(key)
    }
    if (mode === 'run') {
      labStopped = false
      acceptLabResult(action, result, position)
    } else {
      deep.result = result
      deep.thread = result.thread_id
      deep.question = result.question ?? deep.question
      deep.position = position
      highlight(result, deep.position)
      deep.uncertain = deep.stopped = false
      if (!deep.threads.includes(deep.thread)) deep.threads.push(deep.thread)
    }
    if (action === 'status' && !events().length) {
      for (const step of steps) {
        if (step.kind === 'start' || step.kind === 'end') continue
        const prefix = laneLabel(step) + iterationLabel(step.owner ?? step.id, step.iteration)
        if (step.owner) logEvent(prefix + callLabel(step), step.result)
        else if (step.status==='waiting') logEvent(prefix + 'Нужно решение · ' + (node(step.id)?.label ?? step.id))
        else logEvent(prefix + 'Шаг · ' + (node(step.id)?.label ?? step.id), branchName(step))
      }
    }
    if (result.approvals?.length) fit(true)
    else if (!following && !manualViewport) reveal(undefined,true)
    const status = runLabel(result)
    if (events().at(-1)?.label !== status) logEvent(status)
  }

  async function runStream(inputs, readParent = false) {
    if (busy || signal.aborted || standalone || issues.length) return
    pauseReplay()
    const { action, thread_id: thread } = inputs
    const lab = mode === 'run'
    const listing = action === 'threads'
    const branching = action === 'branch'
    const checkpoint = action === 'branch-state'
    const running = !listing && !checkpoint && action !== 'status' && action !== 'edit'
    const previous = lab ? live : deep.result
    const original = branching ? recording(previous,trace.replay.position,events()) : null
    if (debugging) {
      const opts = inputs.debug ??= {}
      if (running && !branching) {
        opts.mode ??= action === 'start' ? 'pause' : 'step'
        opts.breakpoints = debug.ids()
      }
      if (!listing && !branching && !checkpoint && action !== 'start' && action !== 'status') {
        if (!previous?.debug) return
        opts.checkpoint_id = previous.debug.checkpoint_id
      }
    }
    const reviewNode = previous?.status === 'waiting' && previous.thread_id === thread
      ? (action === 'resume'
        ? (previous.approvals ?? [previous]).find(p => p.interrupt_id === inputs.interrupt_id)?.node_id
        : selected)
      : null
    if (!listing && (needsTrust() || (!project && !canvasOnly))) return
    busy = true
    failure = ''
    let onEvent
    const controller = new AbortController()
    const requestSignal = AbortSignal.any([signal, controller.signal])
    if (running) {
      streamController = controller
      if (!lab) {
        if (branching) deep.thread = thread
        deep.uncertain = true
        deep.source = projectRevision()
        deep.stopped = false
      }
      activeCalls.clear()
      if (action === 'start' || action === 'fork' || branching) events().length = 0
      if (branching) {
        // Live events describe only the continuation. Paint the exact prefix,
        // excluding any calls or review decisions made after the fork.
        const prefix = frames({trace:previous.trace.slice(0,inputs.step)})
        highlight(previous,prefix.length - 1,prefix)
      } else if (previous && action !== 'fork') highlight(previous, frames(previous).length - 1)
      else highlight({ trace: [] }, 0)
      delete trace.replay
      setPalette(false)
      setStreamLock(true)
      drawNodes()
      followStep()
      onEvent = streamPanel(thread)
      logEvent('Запуск · ' + thread)
    } else {
      $('#pending').replaceChildren(el('span', '', listing ? 'Проверяю код и потоки…' : action === 'edit' ? 'Сохраняю State…' : 'Читаю состояние потока…'))
      $('header').inert = $('main').inert = true
    }
    try {
      if (listing) {
        if (!await inspectProject(requestSignal)) return
        if (lab) {
          if (!labID) labID = newID()
        } else {
          deep.key = null
          const status = await request('flow-provider', { name: flow.name, provider: 'deepseek' }, requestSignal)
          const settings = await status.json()
          if (status.ok) deep.key = keySource(settings.data)
          else failure = settings.error || 'Не удалось проверить ключ.'
        }
      }
      if (projectRevision()) {
        inputs.project_revision = projectRevision()
        if (!listing) inputs.project_confirmed = true
      }
      const response = await request(lab ? 'flow-lab-live' : 'flow-live', { ...inputs, spec: flow }, requestSignal)
      const event = await readStream(response, onEvent)
      if (requestSignal.aborted) throw Error()
      if (event.type === 'error') {
        failure = event.error || 'Не удалось выполнить действие.'
        if (!lab && running && !response.ok) deep.uncertain = false
        if (inputs.project_revision && ['STALE_PROJECT','PROJECT_MISMATCH','MANIFEST_INVALID','FILE_UNAVAILABLE','TARGET_MISSING','TARGET_CONFLICT'].includes(event.code)) {
          blockProject(failure)
        }
        return
      }
      const result = event.data
      if (listing) {
        if (lab) {
          threads = result.threads
          pythonReady = result.live
        } else {
          deep.threads = result.threads
          deep.ready = result.live
        }
      } else if (result.status === 'new') {
        failure = 'В этом потоке пока нет сохранённых шагов.'
      } else if (checkpoint) {
        if (result.thread_id !== previous.thread_id || !result.scopes?.length || !result.checkpoint_id) throw Error()
        branchDraft = result
        mode = 'branch'
      } else if (readParent) {
        if (result.thread_id !== previous.branch.parent_id) throw Error()
        const pair=comparison(recording(result),recording(previous,trace.replay.position,events()))
        comparisons.set(!lab,pair)
        edgeIndex=-1
        selected=pair.splitId??selected
        mode = 'compare'
        fit()
      } else {
        if (debugging) debug.accept(previous, result, action)
        acceptResult(action, result, reviewNode)
        const pair = comparisons.get(!lab)
        if (branching) {
          const created=comparison(original,recording(result,trace.replay?.position,events()),Object.keys(inputs.patch),inputs.scope)
          comparisons.set(!lab,created)
          if (trace.replay && ['completed','rejected','exhausted'].includes(result.status)) {
            mode = 'compare'
            edgeIndex=-1
            selected=created.splitId??selected
            fit()
          }
        } else if (pair) {
          const side = pair.original.snapshot.thread_id === thread ? 'original' :
            pair.branch.snapshot.thread_id === thread ? 'branch' : null
          if (side) {
            pair[side] = recording(result,trace.replay?.position,events())
            comparisons.set(!lab,comparison(pair.original,pair.branch,pair.edits,pair.scope))
          }
          else comparisons.delete(!lab)
        }
        if (result.status === 'paused') {
          selected = result.debug.next.find(id => debug.ids().includes(id)) ?? result.debug.next[0]
          if (action !== 'edit') fit()
        }
      }
    } catch {
      if (signal.aborted) return
      if (listing) blockProject('Не удалось проверить файлы и потоки. Проверьте подключение к рабочей панели.')
      else if (!controller.signal.aborted) failure = 'Связь с рабочей панелью прервалась. Проверьте состояние потока.'
      if (running && lab) {
        labID = thread
        labStopped = true
        live = parentRun = null
      } else if (controller.signal.aborted) deep.stopped = true
    } finally {
      controller.abort()
      if (!signal.aborted) {
        stopCamera()
        streamController = null
        if (branching && previous === (lab ? live : deep.result)) {
          if (!lab && deep.uncertain) {
            // The new paid thread may exist. Its status must be checked
            // independently, without using the parent's history as its own.
            deep.result = null
          } else {
            if (!lab) deep.thread = previous.thread_id
            events().splice(0,events().length,...original.journal)
            highlight(previous,original.position)
          }
        }
        trace?.activeEdges.clear()
        trace?.activeNodes.clear()
        busy = false
        setStreamLock(false)
        $('main').inert = false
        $('#pending').replaceChildren()
        render()
        if (!listing && !failure) followStep()
      }
    }
  }

  function runPanel(){
   if(issues.length)return showProblems()
   heading('Пробный запуск')
   if(flow.state_access)return explain('Изменения State исполняет Python. Откройте сохранённую схему в LangGraph Builder и выберите «Запуск в Lab».')
   if(usesPython())return explain('Автономный просмотр не исполняет Python. Откройте этот проект в LangGraph Builder и запустите его в Lab.')
   explain('Локальная имитация маршрута. Ответы заданы для примера, инструкции не исполняются. Запросов к модели и внешним сервисам нет.')
   const label=el('label','','Вопрос'),input=el('textarea')
   input.value=trace?.question??'Какие часы работы магазина?';input.rows=3;input.maxLength=512
   label.append(input);panel.append(label)
   const start=btn('Пройти схему',()=>{
    if(!input.value.trim())return notify('Введите вопрос.')
    reviewDrafts.clear()
    trace={...emptyTrace(),ready:[],question:input.value,text:'',next:flow.nodes.find(n=>n.kind==='start').id,steps:[]}
    simulate()
   },'primary','play')
   panel.append(start)
   if(!trace)return
   for(const [name,text] of trace.steps){
    const block=el('div','list')
    block.append(el('p','pill',name),el('p','result',text))
    panel.append(block)
   }
   if(trace.reviews.size){
    const waiting=[...trace.reviews.values()]
    reviewPanel(waiting,trace.reviews.has(selected)?selected:waiting[0].node_id,(decision,pause,fields)=>{
     reviewDrafts.delete(reviewKey(pause,false))
     trace.reviews.delete(pause.node_id)
     Object.assign(trace,{next:pause.node_id,text:fields.edited_text??pause.text,comment:fields.comment,offline:pause.offline})
     simulate(decision)
    })
   }
  }
  function simulate(decision){
   // The offline demo runs each path up to a join or a review. All paths
   // of a fork point to the same barrier, including suspended nested paths.
   while(trace.next || trace.ready.length){
    if(!trace.next)Object.assign(trace,trace.ready.pop())
    const n=node(trace.next),c=n.config
    selected=n.id
    const iteration=(trace.visits.get(n.id)??0)+1
    if(iteration>limit()){
     trace.steps.push(['Достигнут лимит итераций',n.label+' · '+limit()])
     trace.next=null
     trace.reviews.clear()
     break
    }
    let out='next',text=trace.text||trace.question
    if(n.kind==='fork'){
     const group=parallelGroups.get(n.id)
     trace.offline={group,results:new Map(),parent:trace.offline}
     for(const path of group.paths.slice(1).reverse()){
      trace.ready.push({next:path.steps[0].id,text,offline:trace.offline})
     }
     trace.text=text
     trace.visits.set(n.id,iteration)
     trace.visited.add(n.id)
     const parent=branchOf.get(n.id)?.names
     if(parent)trace.lanes.set(n.id,parent.join(' / '))
     trace.steps.push([laneLabel({branch_path:parent})+iterationLabel(n.id,iteration)+n.label,c.branches.join(' · ')])
     for(const e of flow.edges)if(e.from===n.id)follow(e)
     trace.next=group.paths[0].steps[0].id
     continue
    }else if(n.kind==='join'){
     const results=trace.offline.group.paths.map(p=>trace.offline.results.get(p.name))
     trace.text=text=c.merge==='first'?results[0]:c.merge==='last'?results.at(-1):results.join('\n\n')
     trace.offline=trace.offline.parent
    }else if(n.kind==='condition'){
     const v=trace[c.field].toLowerCase(),s=c.value.toLowerCase()
     out=(c.operator==='equals'?v===s:v.includes(s))?'yes':'no'
     text=titles[out]
    }else if(n.kind==='prompt')text=trace.text=c.template.replace(/\{(text|question)\}/g,(_,k)=>trace[k])
    else if(agentKind(n.kind)){
     const answer = (query, stage) => {
       const use = name => {
         const edge = flow.edges.find(e => e.to === n.id && e.in === 'tool' && node(e.from).config.name === name)
         if (!edge) return false
         trace.path.add(edge)
         trace.visited.add(edge.from)
         trace.steps.push([node(edge.from).label, 'Имитация вызова ' + name])
         return true
       }
       const sum = query.match(/(?<!\d)(\d{1,8})\s*\+\s*(\d{1,8})(?!\d)/)
       let value
       if (/час|работ|hours/i.test(query) && use('lookup')) value = 'Магазин открывается в 09:00.'
       else if (/возврат|returns/i.test(query) && use('lookup')) value = 'Для проверки возврата нужен номер заказа.'
       else if (sum && use('calculator')) value = String(Number(sum[1]) + Number(sum[2]))
       if (value && c.max_rounds === 1) {
         out = 'exhausted'
         return 'Достигнут лимит вызовов модели.'
       }
       value ??= 'Демонстрационный ответ на «' + query + '»'
       if (stage) trace.steps.push([stage, value.slice(0,2000)])
       return value
     }
     if (trace.comment) {
       text='Демонстрационная доработка · '+trace.comment+'\n\n'+text
       trace.comment=null
     } else if (n.kind === 'loop') {
       for (let i=1; i<=c.iterations; i++) {
         text = answer(text, 'Итерация ' + i)
         if (out === 'exhausted' || text.toLowerCase().includes(c.until.toLowerCase())) break
       }
     } else if (n.kind === 'parallel') {
       const first = answer(text, 'Ветка 1'), last = answer(text, 'Ветка 2')
       text = out === 'exhausted' || c.merge === 'first' ? first : c.merge === 'last' ? last : first + '\n\n' + last
     } else if (n.kind === 'subgraph') {
       text = answer(text, 'Шаг 1')
       if (out !== 'exhausted') text = answer(text, 'Шаг 2')
     } else text = answer(text)
     trace.text=text
    }else if(n.kind==='approval'){
     if(!decision){
      const path=branchOf.get(n.id)
      if(path)trace.lanes.set(n.id,path.names.join(' / '))
      trace.reviews.set(n.id,{node_id:n.id,prompt:c.prompt,text,iteration,branch_path:path?.names,offline:trace.offline,
        interrupt_id:n.id+'-'+iteration,can_edit:true,can_revise:!!revisionEdge(n.id)})
      trace.next=null
      continue
     }
     out=decision;decision=null
     if(out==='reject')trace.text='Ответ отклонён.'
     text=titles[out]+(out==='revise'?' · '+trace.comment:'')
    }
    trace.visits.set(n.id,iteration)
    const parallel=trace.offline
    const branch=branchOf.get(n.id)?.names.join(' / ')
    if(branch)trace.lanes.set(n.id,branch)
    trace.steps.push([laneLabel({branch})+iterationLabel(n.id,iteration)+n.label,text.slice(0,2000)])
    trace.text=[...trace.text].slice(0,65536).join('')
    trace.visited.add(n.id)
    const edge=flow.edges.find(e=>e.from===n.id&&e.out===out)
    trace.next=edge?.to
    if(edge && (trace.visits.get(edge.to)??0)<limit())follow(edge)
    else trace.currentEdge=null
    if(parallel && trace.next===parallel.group.join.id){
     parallel.results.set(branchOf.get(n.id).name,trace.text)
     if(parallel.results.size!==parallel.group.paths.length)trace.next=null
    }
   }
   if(trace.reviews.size){
    selected=trace.reviews.keys().next().value
    fit(true)
   }
   drawNodes();inspector()
   $('#inspector').scrollTop=$('#inspector').scrollHeight
  }
  function setPalette(open) {
   $('#palette').hidden=!open
   $('#toolsMobile').setAttribute('aria-expanded',String(open))
   if(open){
    $('#palette').scrollTop=0
    $('#closePalette').focus({preventScroll:true})
   }
  }
  function closeInspector(){
   selected=gesture=pending=null
   mode='canvas'
   notify('')
   render()
   view.focus({preventScroll:true})
  }
  function revealInspector(){
   if(container.hasAttribute('data-diagram-only'))container.dispatchEvent(new Event('diagramonlyexit'))
  }
  function showNode(n){
   revealInspector()
   notify('')
   if(mode==='compare')return inspectVisit('nodes',n.id)
   selected=n.id
   pending=null
   mode='props'
   render()
   reveal()
   view.focus({preventScroll:true})
  }
  function selectTab(key){
   revealInspector()
   if(key==='run')return switchRun(debugging)
   if(key==='props'&&mode==='edge')return
   if(!node(selected))selected=firstStep(flow)
   mode=key
   drawNodes()
   inspector()
   $('#tabs .on')?.focus({preventScroll:true})
  }
  function inspector(){
   if(mode!=='branch')branchDraft=null
   editor.classList.toggle('comparing',mode==='compare')
   if(mode!=='compare')editor.classList.remove('expanded')
   const showingDebugger = debugging && (mode === 'run' || mode === 'deepseek')
   editor.classList.toggle('debugging', showingDebugger)
   $('#debugger').setAttribute('aria-pressed',String(showingDebugger))
   editor.classList.toggle('schema', mode === 'state'||mode==='access')
   editor.classList.toggle('deep', mode === 'deepseek')
   const tabs=$('#tabs');tabs.replaceChildren();panel.replaceChildren()
   $('#inspector').hidden=mode==='canvas'
   $('#quickTabs').hidden=mode!=='canvas'
   if(mode==='canvas')return
   setPalette(false)
   if(mode==='compare'){
    const expand=btn('',()=>{
     editor.classList.toggle('expanded')
     syncLabel()
    })
    function syncLabel(){
     const active=editor.classList.contains('expanded')
     expand.textContent=active?'К схеме':'Развернуть'
     expand.setAttribute('aria-label',active?'Свернуть сравнение':'Развернуть сравнение')
     expand.setAttribute('aria-expanded',String(active))
    }
    expand.id='expandCompare'
    syncLabel()
    tabs.append(el('h2','','Сравнить ветки'),expand)
   }
   else for(const [key,label] of Object.entries({props:'Свойства',state:'State',python:'Пример Python',run:'Проверка'})){
    const active=key===mode||(['edge','access'].includes(mode)&&key==='props')||(mode==='source'&&key==='python')||(showingDebugger&&key==='run')
    const caption = key==='run' && showingDebugger ? 'Отладка' : key==='props' && mode==='edge' ? 'Связь' : label
    const b=btn(caption,()=>selectTab(key),active?'on':'')
    if (key === 'state') b.title = 'Схема State и редьюсеры'
    b.setAttribute('aria-pressed',String(active))
    tabs.append(b)
   }
   const close=btn('',closeInspector,'flat','close')
   close.id='closeInspector'
   close.title='Закрыть панель (Esc)'
   close.setAttribute('aria-label','Закрыть панель')
   tabs.append(close)
   const n=node(selected)
   if(mode==='branch')branchPanel()
   else if(mode==='compare')comparisonPanel()
   else if(mode==='props')properties(n)
   else if(mode==='access' && executable(n))accessPanel(n)
   else if(mode==='edge')edgePanel()
   else if(mode==='state')stateEditor.render()
   else if(mode==='python')python(n)
   else if(mode==='source')sourcePanel()
   else if(mode==='plan')planPanel()
   else if(mode==='deepseek')deepPanel()
   else if(standalone)runPanel()
   else labPanel()
   $('#inspector').scrollTop=0
  }
  function showCycles(){
   const returns = feedbackEdges(flow)
   cyclic.clear()
   $('#cycleBar').hidden = !returns.size
   if (!returns.size) return
   // A card belongs to a cycle iff there is a nonempty path back to it.
   const next = new Map(flow.nodes.map(n => [n.id, []]))
   for (const e of flow.edges) if (e.in === 'flow') next.get(e.from).push(e.to)
   for (const [id, children] of next) {
    const reachable = new Set(children)
    for (const key of reachable) {
     if (key === id) { cyclic.add(id); break }
     for (const child of next.get(key)) reachable.add(child)
    }
   }
   $('#cycleCount').textContent = 'Обратные связи · ' + returns.size
   $('#cycleLimit').value = limit()
  }
  function refresh(){
   issues=check();showCycles();drawNodes()
   const picker=$('#goTo')
   picker.replaceChildren(new Option('Узел…',''))
   for(const n of flow.nodes)picker.add(new Option(n.label,n.id))
   picker.onchange=()=>{
    if(!picker.value)return
    showNode(node(picker.value))
   }
   $('#undo').disabled=!undo.length;$('#redo').disabled=!redo.length
   const status=$('#status')
   status.textContent=issues.length?'Проблемы · '+issues.length:'Схема готова'
   status.prepend(icon(issues.length?'warning':'check'))
   status.classList.toggle('warn',!!issues.length)
   sync?.edited()
  }
  function render(){
   $('#name').value=flow.name;refresh();inspector()
  }
  function setup(){
   $('#toggle').hidden=standalone||embedded
   $('#toggle').onclick=()=>{
    pauseReplay()
    editor.hidden=!editor.hidden
    $('#toggle').setAttribute('aria-expanded',String(!editor.hidden))
    $('#toggle b').textContent=editor.hidden?'Открыть  →':'Свернуть  ↑'
    if(!editor.hidden)editor.scrollIntoView({block:'nearest'})
   }
   if(standalone){
    $('#debugger').hidden=true
    $('#runPrimary').textContent='Пробный запуск'
    $('#chooseRun').hidden=true
    $('#plan').hidden=true
    $('#projectCodeButton').hidden=true
    $('#deepseek').hidden=true
    editor.hidden=false
    editor.className='standalone'
   }else if(embedded){
    editor.hidden=false
    editor.className='embedded'
   }

   for(const [title,items] of [['Сценарий',['start','prompt','agent','condition','approval','end']],['Ветвление',['fork','join']],['Код проекта',pythonKinds],['Для агента',['model','tool']],['Составные блоки',composites]]){
    const group=el('div');group.append(el('h3','',title))
    if(items===pythonKinds){group.id='pythonBlocks';group.hidden=true}
    for(const k of items){
     const b=btn(defs[k][0],()=>add(k),'item');b.prepend(emblem(k));b.append(icon('drag'))
     b.draggable=true;b.dataset.kind=k
     b.ondragstart=ev=>{ev.dataTransfer.setData('application/x-lab-block',k);ev.dataTransfer.effectAllowed='copy'}
     group.append(b)
    }
    $('#library').append(group)
   }
   $('#toolsMobile').onclick=()=>setPalette($('#palette').hidden)
   $('#closePalette').onclick=()=>{
    setPalette(false)
    $('#toolsMobile').focus({preventScroll:true})
   }
   $('#quickState').onclick=()=>selectTab('state')
   $('#quickPython').onclick=()=>selectTab('python')
   $('#replayFirst').onclick=()=>seekReplay(0)
   $('#replayBack').onclick=()=>seekReplay(trace.replay.position-1)
   $('#replayPlay').onclick=toggleReplay
   $('#replayNext').onclick=()=>seekReplay(trace.replay.position+1)
   $('#replayLast').onclick=()=>seekReplay(trace.replay.steps.length-1)
   $('#replayRange').oninput=e=>seekReplay(e.target.valueAsNumber)
   $('#replayState').onclick=()=>seekReplay(trace.replay.position,{details:true})
   $('#replayBranch').onclick=prepareBranch
   $('#replayCompare').onclick=compareBranches
   $('#autoFollow').onclick=()=>setFollowing(!following)
   $('#replaySpeed').onchange=e=>{
    replaySpeed=Number(e.target.value)
    if(replayTimer!==null)seekReplay(trace.replay.position,{autoplay:true})
   }
   const pauseOnInteraction=e=>{if(!e.target.closest('#replayPlay,#cameraTools'))pauseReplay()}
   editor.addEventListener('pointerdown',pauseOnInteraction,true)
   editor.addEventListener('keydown',pauseOnInteraction,true)
   $('#fit').onclick=()=>{notify('');fit(false,true)}
   $('#minus').onclick=()=>zoom(z/1.2)
   $('#plus').onclick=()=>zoom(z*1.2)
   $('#one').onclick=()=>reveal(1)
   $('#undo').onclick=()=>restore(undo,redo);$('#redo').onclick=()=>restore(redo,undo)
   $('#cycleLimit').onchange=ev=>{
    const input=ev.target
    if(!input.validity.valid){
     input.value=limit()
     return notify('Укажите целое число от 1 до 50.')
    }
    if(input.valueAsNumber===limit())return
    snapshot()
    flow.max_iterations=input.valueAsNumber
    if(mode!=='canvas')mode='props'
    render()
   }
   $('#cycleExample').onclick=()=>{
    sync?.disconnect();snapshot();apply(structuredClone(cycleExample),'check')
    setPalette(false);sync?.connect()
    notify('Запустите в Lab и проследите, как к ответу добавляются три отметки.')
   }
   $('#forkExample').onclick=()=>{
    sync?.disconnect();snapshot();apply(structuredClone(forkExample),'fork')
    setPalette(false);sync?.connect()
    notify('Две ветки подготовят ответы одновременно. '+(standalone?'Нажмите «Пробный запуск».':'Посмотрите результат в Lab.'))
   }
   $('#nestedExample').onclick=()=>{
    sync?.disconnect();snapshot();apply(structuredClone(nestedExample),'inner_fork')
    setPalette(false);sync?.connect()
    notify('Ветка x добавит две отметки. Проследите, как завершатся сначала проверки, затем оба задания.')
   }
   $('#approvalExample').onclick=()=>{
    sync?.disconnect();snapshot();apply(structuredClone(approvalExample),'approval_x')
    setPalette(false);sync?.connect()
    notify('В ветке b верните ответ Консультанту с комментарием. В ветке a / x можно исправить текст запроса.')
   }
   $('#empty').onclick=()=>{sync?.disconnect();snapshot();apply({flow_version:1,name:'new-agent',nodes:[],edges:[],layout:{}});setPalette(false)}
   $('#reset').onclick=()=>{sync?.disconnect();snapshot();apply(structuredClone(example),'agent');setPalette(false);sync?.connect()}
   $('#name').onchange=ev=>{
    snapshot();flow.name=ev.target.value.trim();render()
    if(validName(flow.name)) sync?.connect()
   }
   $('#debugger').onclick=()=>switchRun(true)
   $('#status').onclick=()=>switchRun(debugging)
   // Opening a run prepares its settings. A paid request still requires
   // explicit confirmation in the DeepSeek panel, including after a switch.
   const runPrimary=$('#runPrimary'), chooseRun=$('#chooseRun'), more=$('#moreProject')
   const options=$('#runOptions'), actions=$('#projectActions')
   let paidMode=false
   function closeMenus(restore=false){
    const opener=!options.hidden?chooseRun:actions.hasAttribute('data-open')?more:null
    if(!opener)return
    actions.removeAttribute('data-open')
    options.hidden=true
    opener.setAttribute('aria-expanded','false')
    if(restore)opener.focus({preventScroll:true})
    return true
   }
   function toggleMenu(opener,group){
    const open=opener.getAttribute('aria-expanded')==='false'
    closeMenus()
    if(!open)return
    opener.setAttribute('aria-expanded','true')
    if(group===options)options.hidden=false
    else actions.setAttribute('data-open','')
    ;(group.querySelector('button[aria-pressed=true]')??group.querySelector('button'))?.focus({preventScroll:true})
   }
   chooseRun.onclick=()=>toggleMenu(chooseRun,options)
   more.onclick=()=>toggleMenu(more,actions)
   actions.addEventListener('click',()=>closeMenus(true),true)
   $('#projectState').onclick=()=>selectTab('state')
   $('#projectPython').onclick=()=>selectTab('python')
   function dismissMenus(event){
    if(options.hidden&&!actions.hasAttribute('data-open'))return
    const path=event.composedPath()
    if(![chooseRun,more,options,actions].some(item=>path.includes(item)))closeMenus()
   }
   document.addEventListener('pointerdown',dismissMenus,{signal,capture:true})
   document.addEventListener('focusin',dismissMenus,{signal,capture:true})
   function prepareRun(paid){
    closeMenus(true)
    if(!standalone){
     paidMode=paid
     $('#test').setAttribute('aria-pressed',String(!paid))
     $('#deepseek').setAttribute('aria-pressed',String(paid))
     runPrimary.lastElementChild.textContent=paid?'Запустить с DeepSeek':'Запустить в Lab'
     runPrimary.title=paid?'Платный API · перейти к подтверждению':'Открыть запуск с тестовой моделью без API-ключа'
    }
    switchRun(false,paid)
   }
   runPrimary.onclick=()=>prepareRun(paidMode)
   $('#test').onclick=()=>prepareRun(false)
   $('#plan').onclick=()=>preview()
   $('#projectCodeButton').onclick=()=>projectCode()
   $('#deepseek').onclick=()=>prepareRun(true)
   $('#save').onclick=()=>{
    if(!validDraft(flow)){notify('Проверьте имя и заполните обязательные поля.');return}
    const link=el('a')
    link.download=flow.name+'.flow.json'
    const file=new Blob([JSON.stringify(flow)],{type:'application/json'})
    if(file.size>1048576)return notify('Схема превышает 1 МиБ.')
    link.href=URL.createObjectURL(file)
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000)
    notify('Схема экспортирована в JSON.')
   }
   $('#open').onclick=()=>$('#file').click()
   $('#file').onchange=async e=>{
    const file=e.target.files[0];if(!file)return
    // A shadow DOM event loses its target when the asynchronous read yields.
    e.target.value=''
    try{
     if(file.size>1048576)throw Error()
     const data=JSON.parse(await file.text())
     if(signal.aborted||busy)return
     if(!validDraft(data))throw Error()
     sync?.disconnect()
     snapshot();apply(data,firstStep(data));notify('Схема открыта.')
     sync?.connect()
    }catch{notify('Нужен файл flow_version 1 до 1 МБ с корректными полями и портами.')}
   }
   view.ondragover=e=>{if(e.dataTransfer.types.includes('application/x-lab-block'))e.preventDefault()}
   view.ondrop=e=>{e.preventDefault();if(busy)return;const k=e.dataTransfer.getData('application/x-lab-block');if(Object.hasOwn(defs,k))add(k,point(e.clientX,e.clientY))}
   view.onwheel=e=>{e.preventDefault();const r=view.getBoundingClientRect();zoom(z*(e.deltaY<0?1.09:1/1.09),e.clientX-r.left,e.clientY-r.top)}
   view.onpointerdown=e=>{
    if(e.button!==0||e.target.closest('#bar,#zoom,#playback,#status,#feedback,#lines,#goTo,.breakpoint,.access-pin'))return
    stopCamera()
    if(streamController){
     gesture={x:e.clientX,y:e.clientY,tx,ty}
     view.setPointerCapture(e.pointerId)
     return
    }
    setPalette(false)
    const p=e.target.closest('.port')?.port,card=e.target.closest('.card')
    if(mode==='compare'){
     gesture={x:e.clientX,y:e.clientY,tx,ty,visit:card?.dataset.id}
     view.setPointerCapture(e.pointerId)
     return
    }
    if(!p && card?.classList.contains('needs-review')){
     if(!e.target.closest('.review-button'))chooseReview(card.dataset.id)
     return
    }
    if (!p && card && debugging && debugResult()?.status === 'paused') {
      selected = card.dataset.id
      debug.choose(selected, debugResult())
      drawNodes()
      reveal()
      return
    }
    gesture={x:e.clientX,y:e.clientY,p,card,tx,ty,moved:false}
    if(p){
     if(pending){gesture=null;joinPorts(p);return}
     pending=p
     for(const port of shadow.querySelectorAll('.port'))port.classList.toggle('match',compatible(p,port.port))
    }else if(card){
     selected=card.dataset.id;mode='props';pending=null;gesture.origin={...flow.layout[selected]}
     for(const item of shadow.querySelectorAll('.card'))item.classList.toggle('active',item===card)
    }
    view.setPointerCapture(e.pointerId)
   }
   view.onpointermove=e=>{
    if(!gesture){if(pending)drawLines(point(e.clientX,e.clientY));return}
    const dx=e.clientX-gesture.x,dy=e.clientY-gesture.y
    if(!gesture.moved&&Math.hypot(dx,dy)<4)return
    if(!gesture.moved&&gesture.card&&!gesture.p)snapshot(true)
    gesture.moved=true
    if(gesture.p)drawLines(point(e.clientX,e.clientY))
    else if(gesture.card){
     const pos=flow.layout[selected]
     pos.x=clamp(gesture.origin.x+dx/z);pos.y=clamp(gesture.origin.y+dy/z)
     gesture.card.style.left=pos.x+'px';gesture.card.style.top=pos.y+'px';drawLines()
    }else{setFollowing(false);manualViewport=true;tx=gesture.tx+dx;ty=gesture.ty+dy;transform()}
   }
   view.onpointerup=e=>{
    const g=gesture;gesture=null;if(!g||streamController)return
    if(mode==='compare'){
     if(g.visit&&!g.moved)inspectVisit('nodes',g.visit)
     return
    }
    if(g.p){
     const target=shadow.elementFromPoint(e.clientX,e.clientY)?.closest('.port')?.port
     if(g.moved&&target){joinPorts(target);return}
     if(g.moved)pending=null
     else notify('Выберите второй порт. Для отмены нажмите Esc.')
    }else if(!g.card&&!g.moved && !(debugging && debugResult()))return closeInspector()
    else if(g.card&&!g.moved)return showNode(node(g.card.dataset.id))
    render()
   }
   view.onpointercancel=()=>{pending=gesture=null;if(!busy)render()}
   editor.onkeydown=e=>{
    if(busy)return
    if(e.key==='Escape'){
     if(closeMenus(true))return
     if(mode==='compare'&&editor.classList.contains('expanded'))return $('#expandCompare').click()
     if(!$('#palette').hidden)return $('#closePalette').click()
     if(pending||gesture){
      gesture=pending=null
      notify('')
      return render()
     }
     if(mode!=='canvas')return closeInspector()
    }
    if(e.target.closest('input,textarea,select'))return
    if(mode==='compare')return
    if(gesture)return
    if(mode!=='canvas' && mode!=='state' && (e.key==='Delete'||e.key==='Backspace')){e.preventDefault();if(mode==='edge')cut(flow.edges[edgeIndex]);else remove()}
    if((e.ctrlKey||e.metaKey)&&e.code==='KeyZ'){e.preventDefault();e.shiftKey?restore(redo,undo):restore(undo,redo)}
   }
   let visible=false, beforeFocus=null, restoreViewport=false
   container.addEventListener('diagramonlychange',event=>{
    closeMenus()
    if(event.detail){
     beforeFocus={tx,ty,z,manualViewport,focused:world.hasAttribute('data-focused'),flow,selected}
    }else{
     restoreViewport=!!beforeFocus
    }
   },{signal})
   const resize=new ResizeObserver(()=>{
    const wasVisible=visible
    visible=!!view.clientWidth
    if(restoreViewport){
     if(visible&&flow===beforeFocus.flow&&selected===beforeFocus.selected){
      ;({tx,ty,z,manualViewport}=beforeFocus)
      world.toggleAttribute('data-focused',beforeFocus.focused)
      transform()
     }else if(visible)fit()
     beforeFocus=null
     restoreViewport=false
    }else if(visible){
     if(actions.hasAttribute('data-open')&&!more.offsetWidth)closeMenus()
     if(following&&(streamController||!$('#playback').hidden))followStep(true)
     else fit((mode==='run'||mode==='deepseek') && !!trace?.reviews.size)
     if(mode==='props'&&node(selected))reveal()
    }
    if(!sync||visible===wasVisible)return
    if(!visible)sync.flush()
    else if(!sync.revision&&validName(flow.name))sync.connect(!draft&&!undo.length)
    else sync.poll()
   })
   resize.observe(view)
   signal.addEventListener('abort',()=>{
    stopCamera()
    clearTimeout(replayTimer)
    streamController?.abort()
    if(!standalone&&!lesson){
     drafts.delete(scope)
     drafts.set(scope,{ flow, interrupted: deep.uncertain ? deep.thread : null, debug: debugging && deep.uncertain, revision: deep.source, canvasOnly })
     if(drafts.size>5)drafts.delete(drafts.keys().next().value)
    }
    clearTimeout(noteTimer)
    resize.disconnect()
    shadow.replaceChildren()
   },{once:true})
   notify('');render();fit()
  }
  setup()
  return {
    get busy() { return busy },
    async refreshKey(back) {
      if (signal.aborted || standalone || busy) return
      if (mode === 'deepseek' && !issues.length && !unsupported().length) {
        deep.key = null
        await send('flow-provider', { name: flow.name, provider: 'deepseek' }, 'Проверяю локальную настройку…',
          result => { deep.key = keySource(result) })
      } else if (mode === 'props' && node(selected)?.config.provider === 'deepseek') {
        inspector()
      }
      if (back && !signal.aborted && !editor.hidden) {
        $('#inspector').scrollIntoView({ block: 'nearest' })
        panel.querySelector('textarea,button')?.focus({ preventScroll: true })
      }
    },
  }
}
