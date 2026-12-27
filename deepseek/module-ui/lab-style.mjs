export const labStyle = `
:host {display:block; container-type:inline-size; font:14px/1.5 system-ui,sans-serif; color-scheme:light; color:#20283d; --line:#dce1ec; --accent:#4338ca; --muted:#58667e}
* {box-sizing:border-box; min-width:0}
[hidden], :is(.error,.pending):empty {display:none}
button,select,input,textarea {border:1px solid #cdd4e1; border-radius:8px; background:white; color:inherit; font:inherit; font-size:13px; padding:7px 11px; max-width:100%}
button,select,summary {font-weight:550; cursor:pointer}
button:hover,select:hover {background:#f3f5ff; border-color:#a8afe7}
:focus-visible {outline:3px solid #638bf1; outline-offset:2px}
.primary {background:var(--accent); color:white; border-color:var(--accent)}
.primary:hover {background:#382cac}
:host {--builder-height:max(440px,calc(var(--workspace-room,100dvh - 110px) - 54px))}
:host > [hidden] {display:none!important}
.example-bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:0 0 8px}
.example-bar button{color:var(--accent)}
.workspace-bar,.workspace-modes {display:flex;align-items:center;gap:6px}
.workspace-bar {position:relative;padding:8px 0;background:white;flex-wrap:wrap}
.workspace-bar button {white-space:nowrap;min-height:34px;padding:5px 10px}
.workspace-bar button[hidden] {display:none}
.workspace-modes {margin-right:auto;gap:2px;background:#f0f3f9;padding:3px;border-radius:10px}
.workspace-modes button {border-color:transparent;background:transparent;color:var(--muted);min-height:31px}
.workspace-modes button:hover {color:var(--accent)}
.workspace-modes button[aria-pressed=true] {background:white;color:var(--accent);box-shadow:0 1px 4px #132d5c1a}
.diagram-only {color:var(--accent)}
.diagram-only kbd {padding:1px 5px;margin-left:10px;border:1px solid var(--line);border-radius:4px;font-size:11px}
:host([data-diagram-only]) .workspace-bar > :not(.diagram-only) {display:none}
:host([data-diagram-only]) .workspace-bar {padding:4px 0;justify-content:flex-end}
:host([data-diagram-only]) .workspace-bar ~ div {--builder-height:max(440px,calc(var(--workspace-room,100dvh) - 44px))}
.progress {display:block;color:var(--muted);font-size:12px;padding:12px 18px 0}
@container(max-width:850px) {
  .workspace-bar button {padding-inline:6px;font-size:12px}
  .workspace-bar .new-project {width:34px;font-size:20px;line-height:1}
  .new-project span {display:none}
}
@container(max-width:680px) {
  .workspace-bar {padding:3px 0;gap:3px}
  .workspace-modes {flex:1 0 calc(100% - 76px);padding:2px}
  .workspace-modes button {flex:auto;padding-inline:3px}
  .workspace-bar .shared {margin-left:auto}
  .workspace-bar ~ div {--builder-height:max(420px,calc(var(--workspace-room,100dvh - 110px) - 80px))}
}
@container(min-width:345px) and (max-width:680px) {
  .workspace-modes {flex-basis:calc(100% - 121px)}
  .workspace-bar .new-project {width:78px;font-size:12px}
  .new-project span:last-child {display:inline}
}
@container(max-width:340px) {
  .workspace-bar button {font-size:11px;padding-inline:2px}
  .workspace-bar .shared button.row {gap:4px}
}
section {background:white; border:1px solid var(--line); border-radius:14px; margin:0 0 20px; overflow:hidden}
p {margin:0; overflow-wrap:anywhere}
.intro, .history-bar {padding:14px 18px; border-bottom:1px solid var(--line)}
.row {display:flex; align-items:center; gap:8px; flex-wrap:wrap}
.split {justify-content:space-between}
.top select:first-child {margin-right:auto; font-size:15px; font-weight:650; color:#202752}
.goal {margin:10px 0 6px; font-size:15px}
.muted, summary {font-size:12px; color:var(--muted)}
summary:hover, .link {color:var(--accent)}
.settings[open] {background:#f6f7fb; padding:12px; border-radius:10px}
.settings[open] summary {margin-bottom:10px}
.settings details {margin-top:12px}
.settings .row, form.row {align-items:end; margin-top:10px}
label:not(.option) {display:grid; flex:1 1 124px; gap:4px; font-size:12px; color:var(--muted)}
label :is(input,textarea,select) {color:#212940; width:100%; min-width:0}
label:first-child {flex-grow:2}
.error, .pending, .attention {padding:10px 18px; background:#fef2f2; color:#a2203d; font-weight:550}
.pending {color:#4037a1; background:#eff1ff}
.attention {margin-top:12px; border-radius:8px; color:#7e440b; background:#fff6e6}
.tag {padding:4px 9px; border-radius:6px; font-size:12px; font-weight:550; background:#eff2f8; color:#47566e; overflow-wrap:anywhere}
.live, .finished {color:#08665d; background:#d8f6f0}
.shared [hidden] {display:none}
.shared button.row[aria-expanded=true] {border-color:var(--accent);color:var(--accent)}
.key-indicator {font-size:12px;color:var(--muted);border-left:1px solid var(--line);padding-left:7px}
.key-indicator.configured {color:#08665d}
.shared .tag {justify-self:start}
.shared form {position:absolute;z-index:40;right:0;top:100%;width:min(100%,520px);box-shadow:0 12px 36px #17203824;border:1px solid var(--line);border-radius:12px;background:white;padding:16px;display:grid;gap:9px;font-size:13px;max-height:70dvh;overflow:auto}
.shared form .row {align-items:end}
.shared .danger {color:#ad3525; border-color:#efc9c3}
.shared .danger:hover {background:#fff1eb}
.shared .row p {width:100%}
.shared [role=status]:empty {display:none}
.shared [role=status] {color:var(--muted)}
.shared form[inert] {opacity:.6}
@container(max-width:500px) {
  .shared form label {flex-basis:100%}
  .shared form {padding:10px}
}
@media(prefers-color-scheme:dark) {
  .workspace-bar {color-scheme:dark;--muted:#aebdd2;--line:#3a465b;--accent:#acbaff;--surface:#1b2434;--soft:#26344a;color:#e7edf7;background:transparent}
  .workspace-bar :is(button,input,select),.shared form {color:inherit;background:var(--surface);border-color:var(--line)}
  .workspace-modes,.workspace-bar button:hover,.shared .tag {background:var(--soft);color:var(--muted)}
  .workspace-modes button {background:transparent;color:var(--muted);border-color:transparent}
  .workspace-modes button[aria-pressed=true],.workspace-bar .diagram-only {color:var(--accent);background:var(--surface)}
  .shared :is(.primary,.primary:hover) {background:#465bd1;color:white}
  .shared .danger {color:#ffb6bb;border-color:#76434d}
  .shared .danger:hover {background:#512633}
  .shared .live,.key-indicator.configured {color:#79e0c3}
}
.waiting,.failed {color:#8f480c; background:#fff1d6}
.history {gap:4px}
.history button {font:12px/1.5 ui-monospace,monospace; padding:5px 8px; border-radius:7px}
.history [aria-current=true], .tabs [aria-pressed=true] {border-color:#b9c1ff; color:#3830b3; background:#eef0ff; font-weight:650}
.split-view {display:grid; grid-template-columns:minmax(0,1.25fr) minmax(384px,1fr)}
.map {padding:18px; background:radial-gradient(#dbe2ed .9px, transparent .9px) center / 18px 18px #f8fafc; border-right:1px solid var(--line)}
.map svg {display:block; max-width:520px; margin:12px auto}
.map g[role=button]:hover rect:last-of-type {stroke:#4338ca; stroke-width:2}
.map [data-edge]:is(:hover,:focus-visible) path:last-of-type {stroke:var(--accent); stroke-width:3}
.map [data-edge]:is(:hover,:focus-visible) text {fill:var(--accent)}
.map [data-edge]:focus-visible {outline:none}
.map [data-edge]:focus-visible path:first-of-type {stroke:rgb(67 56 202 / 14%)}
.transition {display:grid; gap:6px; color:#354565}
.transition strong {color:#20283d}
.transition code {font-size:13px; color:var(--accent)}
.legend {justify-content:center; font-size:12px; color:var(--muted); gap:8px 14px}
.legend span:not(:last-child)::before {content:''; display:inline-block; width:9px; height:9px; margin-right:6px; border-radius:3px; background:var(--accent)}
.legend .next::before {background:#99f6e4!important; box-shadow:inset 0 0 0 1px #0f766e}
.map>.muted {text-align:center}
.checkpoint {border-top:1px solid var(--line); margin-top:14px; padding-top:12px; display:grid; gap:6px}
.checkpoint p {font:11px/1.5 ui-monospace,monospace}
.inspector {padding:16px 18px}
.tabs {gap:4px}
.tabs button {border-color:transparent; color:var(--muted); padding:6px 10px}
.pane {margin-top:16px; display:grid; gap:12px; align-content:start}
.explain {line-height:1.55; color:#354565}
table {border-collapse:collapse; width:100%; table-layout:fixed; font-size:12px; text-align:left; overflow-wrap:anywhere}
th,td {padding:8px; vertical-align:top; border-bottom:1px solid #e6eaf2}
th {font-weight:600; color:var(--muted)}
th:first-child {width:24%}
td {white-space:pre-wrap}
.changed {background:#f0fbf8}
.changed th {color:#0a665f; box-shadow:inset 2px 0 #13a697}
.link {display:block; padding:0; margin-top:4px; font-size:11px; border:none; background:none; overflow-wrap:anywhere}
.msg {margin-bottom:4px; display:grid; gap:1px}
.msg b {font-weight:600; color:var(--muted)}
pre,.reply {white-space:pre-wrap; overflow-wrap:anywhere; background:#f4f6fb; border-radius:8px; padding:12px; max-height:430px; overflow-y:auto; font-size:12px; margin:6px 0}
.source {background:#172035; color:#e4ebff; line-height:1.65; tab-size:4; margin:0; counter-reset:line; padding:12px 0}
.source span {display:block; counter-increment:line; padding-right:8px; padding-left:42px}
.source span::before {content:counter(line); color:#a2b3d4; display:inline-block; width:31px; margin:0 11px 0 -42px; text-align:right; user-select:none}
.highlight {background:#254367; color:#f1faf9}
.option {display:flex; align-items:center; gap:8px; background:#f7f8fb; padding:10px; border-radius:8px; cursor:pointer}
.option:has(:checked) {background:#eef0ff}
input[type=radio] {accent-color:var(--accent); width:15px; height:15px; flex:none}
.reply {font:inherit}
@container(max-width:780px) {
  .split-view {grid-template-columns:1fr}
  .map {border-right:none; border-bottom:1px solid var(--line)}
  .map svg {max-width:330px}
  .intro,.history-bar,.map,.inspector {padding:12px}
  .tabs button {font-size:12px; padding:5px}
  th,td {padding:5px}
  .top select:first-child {width:100%}
}
`
