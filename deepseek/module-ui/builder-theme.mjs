// Shared by the two shadow roots and the standalone diagram. Keep the
// semantic colours of source tokens and before/after values independent.
export const builderTheme = `
@media (prefers-color-scheme: dark) {
  :host {
    color-scheme:dark;--ink:#e7edf7;--muted:#aebdd2;--line:#3a465b;--soft:#26344a;
    --accent:#acbaff;--surface:#1b2434;--canvas:#111a29;--orange:#ffc082;--purple:#ceb7ff;
    --success:#83dfbd;--success-bg:#153934;--grid:#304058;
  }
  #editor,aside,#palette .palette-heading,#tabs,#bar,#zoom,#playback,#runOptions,
  #projectActions[data-open],section:not(#viewport),.zoom,.trace-tools,.replay-strip,
  .inspector-header,.inspector .run-form,.inspector .run-trace,.wizard-top,.wizard-actions,
  dialog.application-wizard,dialog.edit-dialog,#projectCode,.code-confirm {
    color:var(--ink);background:var(--surface);border-color:var(--line)
  }
  button,select,input,textarea:not(.code-input,.code-editor) {
    background-color:var(--surface);color:var(--ink);border-color:var(--line)
  }
  button:hover:not(:disabled),.flat:hover,.inspector button.neighbor,
  #runOptions button[aria-pressed=true],#panel .key-buttons button:first-child,
  .compare-pane>.compare-summary,.changed-fields button,.compare-jumps button:not([aria-pressed=true]),
  .switcher button[aria-pressed=true],#bar #debugger[aria-pressed=true] {
    color:var(--accent);background:var(--soft);border-color:var(--line)
  }
  button.primary,button.primary:hover:not(:disabled),#bar #toolsMobile,#bar #toolsMobile:hover {
    color:white;background:#465bd1;border-color:#536be4
  }
  button.primary:hover:not(:disabled),#bar #toolsMobile:hover {background:#384dbb}
  #bar button,#zoom button,#panel .compare-tip,.inspector .branch-key {color:var(--muted)}
  #status,#panel .deep-key,#panel .state-delta h3,#panel .run-status[data-status=completed] {color:var(--success)}
  #status.warn,#panel .deep-key.missing,.notice,.error {color:var(--orange)}
  .project>.error,#panel .billing,#panel .caution,#syncBar.warn {background:#492f1b;color:#ffca91;border-color:#79542b}
  #syncBar,#panel .access-link,#panel .access-help,#panel .schema-sample,#panel .state,
  #panel .delta-line.changed,.run-status {background:var(--success-bg);color:var(--success);border-color:#336056}
  #panel .state-delta,#panel .run-source,#panel .access-actions,#panel .schema-actions,
  #panel .events li,#panel .note:not(.billing,.caution,.error),#panel .access-table tbody tr:hover,
  .wizard-tree,.wizard-deps,.wizard-code,.wizard-stage,.wizard-stats span,.run-form,.run-trace,
  .flow-mini,.code-files,.code-picker,.code-switch,.field-preview,.code-switch button[aria-pressed=true] {
    background:var(--soft);border-color:var(--line);color:var(--ink)
  }
  #panel .events small,#panel #streamStage,.code-switch button,.code-group button,#projectCode h3,
  .wizard-path,.wizard-tree button,.wizard-folder,.job-row small {color:var(--muted)}
  #panel .branch-monitor,#panel .branch-row,#panel .branch-row.nested,#panel button.branch-row:hover {
    background:var(--soft);color:var(--ink);border-color:var(--line)
  }
  #panel .branch-row[data-state=done]{border-left-color:var(--success)}
  #panel .branch-row[data-state=running]{border-left-color:var(--accent)}
  #panel .branch-row b,#panel .branch-monitor>strong,#panel .branch-monitor .nested-title,
  #panel .branch-row[data-state=running] b small {color:var(--accent)}
  #panel .branch-row[data-state=done] b small {color:var(--success)}
  #panel .review,#panel .branch-row[data-state=paused]{background:#473222;color:var(--ink);border-color:#79542b}
  #panel .review label,#panel .review .review-edit,#panel .branch-row[data-state=paused] b small {color:var(--orange)}
  #panel .review .review-warning {color:#ffabb2}
  #projectCode .code-group button[aria-current=true],#projectCode .code-group button:hover,
  #panel .debug-fields button {background:#253e56;color:#c5e0ff}
  #panel .delete {color:#ffabb2}
  #panel .delete:hover {background:#50212c}
  #panel .branch-pickers label {color:var(--ink)}
  #panel .branch-pickers label::before {background:color-mix(in srgb,var(--path-color) 66%,white)}
  #feedback.note {color:var(--canvas)}
  #viewport,.canvas,.desk.replaying {
    background-color:var(--canvas);background-image:radial-gradient(var(--grid) .85px,transparent 1px)
  }
  .card:not([data-compare]) {background:var(--surface);border-color:#586982}
  .card.visited:not([data-compare]) {background:#193433;border-color:#52bc9f}
  .card.invalid:not([data-compare]) {border-color:#ff8a64}
  .card.active:not([data-compare]),.card.in-flight:not([data-compare]) {border-color:var(--accent);background:#263453}
  .card.needs-review:not([data-compare]) {background:#473222}
  #editor .card.debug-next {background:#372c54}
  .card:not([data-compare]) .branch:not(.fork .branch),.card:not([data-compare]) small,
  #world[data-compact] .card:not([data-compare]) small {color:var(--muted)}
  .card[data-compare] {color:#1e293b;--muted:#50617a;--line:#cbd5e1}
  .card .port {outline-color:var(--surface)}
  .canvas .node:not([data-compare],[data-replay],[data-run-status]) rect {fill:var(--soft);stroke:#7588a8}
  .canvas .node:not([data-compare],[data-replay],[data-run-status]) .node-title {fill:var(--ink)}
  .canvas .node:not([data-compare],[data-replay],[data-run-status]) .node-sub {fill:var(--muted)}
  .canvas .node:not([data-compare]):is(:hover,:focus-visible,.endpoint,.chosen) rect {stroke:var(--accent)}
  .canvas .node[data-replay=current] .node-sub,.canvas .edge.chosen .edge-label {fill:#3647a3}
  .canvas .edge:not([data-compare],[data-replay],.chosen,:hover,:focus-visible) .wire {stroke:#8b9ebd}
  .canvas .delta-badge {fill:var(--ink);stroke:var(--canvas)}
  .compare-legend span,.compare-steps label {color:color-mix(in srgb,var(--path-color) 52%,white)}
  .compare-steps select {border-left-color:color-mix(in srgb,var(--path-color) 64%,white)}
}
`
