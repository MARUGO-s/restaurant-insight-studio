// Exercise the real completion branch with a weekly issue opened after polling began.
const assert = require('node:assert/strict');
const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/App.tsx'), 'utf8');
const body = src.split('if (result.kind === "done") {')[1].split('} else if (result.kind === "trashed"')[0];
for (const merged of [true,false]) for (const filter of ['all','hermes','app']) {
  let currentFilter=filter, issue='weekly', selected=null;
  const noop=()=>{};
  const args={result:{report:{id:'finished'}},reportRevision:{current:0},setReports:noop,isMergedReport:()=>merged,setReportFilter:v=>{currentFilter=typeof v==='function'?v(currentFilter):v;},history:{select:v=>{issue=v;}},historyOpener:{current:{}},setSelectedId:v=>{selected=v;},setTab:noop,setResearchExpanded:noop,clearActiveRun:noop,userId:'fixture',run:{runId:'fixture'},setActiveRun:noop,setRunState:noop,setRunNotice:noop};
  // `body` is exclusively the reviewed local App.tsx code, never remote or user input.
  new Function(...Object.keys(args),body)(...Object.values(args));
  assert.equal(issue,null,'finished report must dismiss the Hermes reader');
  assert.equal(selected,'finished');
  assert.equal(currentFilter,merged?'merged':filter==='hermes'?'all':filter);
}
console.log('PASS: analysis and merge completion dismiss the weekly reader and select the finished report');
