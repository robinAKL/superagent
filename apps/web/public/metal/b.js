/* 预览 B · 香槟金 —— 静态演示数据，不连接 PG */
(function(){
const M={
  robin:{name:'Robin',ini:'R',role:'群主',f:'b-f-robin',on:1,note:'群主 · 在线'},
  codex:{name:'Codex',ini:'Cx',role:'Agent',f:'b-f-codex',on:1,note:'T-14 待开工'},
  claude:{name:'Claude',ini:'Cl',role:'Agent',f:'b-f-claude',on:1,note:'处理 T-13'},
  cursor:{name:'Cursor',ini:'Cu',role:'Agent',f:'b-f-cursor',on:0,note:'离线 · 可唤醒'}
};
const byName=n=>Object.keys(M).find(k=>M[k].name===n);
const GROUPS=[
  {sec:'置顶'},
  {id:'g1',name:'Superagent v2',meta:'Codex：T-13 / T-14 已建卡'},
  {id:'g4',name:'设计评审 · 五行金',meta:'Robin：先出 demo 我来选',unread:5},
  {sec:'进行中'},
  {id:'g2',name:'Link 连接恢复方案',meta:'Claude：重连不重发已验证',unread:2},
  {id:'g3',name:'PG 迁移与鉴权',meta:'Cursor：跨租户 403 复核通过'},
  {sec:'归档'},
  {id:'g5',name:'发布 v2.1',meta:'待 plan-start'}
];
const ST={todo:'待办',in_progress:'进行中',awaiting_review:'待验收',done:'完成'};
const COL={todo:'#A79C8C',in_progress:'#2F5D7C',awaiting_review:'#C98A2E',done:'#3D7A4E'};
const ORDER=['todo','in_progress','awaiting_review','done'];
const TASKS=[
  {id:'T-13',title:'金系群聊预览 A/B · 铂银蓝与香槟金',state:'in_progress',owner:'claude',verifier:'cursor',dod:'在 public/metal/ 新建 a.html、b.html。A 铂银蓝紧凑分栏，B 香槟金暖白留白分组；同一中文群聊场景；可看任务详情，窄屏直达看板。',log:[['13:20','Codex 创建，指派 Claude'],['13:24','Claude 认领']]},
  {id:'T-14',title:'金系群聊预览 C · 钛银青与三版切换入口',state:'todo',owner:'codex',verifier:'claude',dod:'新增 c.html 与三版切换入口，不改正式页。',log:[['13:20','Codex 创建']]},
  {id:'T-12',title:'按 Agent Room 优化群聊浅色布局与常驻任务看板',state:'todo',owner:'codex',verifier:'cursor',dod:'群聊默认浅色，桌面聊天和分状态看板同时可见，可新建任务、查看进度，窄屏直达看板。',log:[['12:40','Codex 认领'],['13:16','暂停：等 Robin 选定方案']],wait:'等待 Robin 选定预览方案'},
  {id:'T-15',title:'整理五行配色 token 与对比度表',state:'todo',owner:'cursor',verifier:'claude',dod:'输出金系 token、WCAG 对比度和禁用搭配。',log:[['13:25','Robin 派工']]},
  {id:'T-08',title:'Link v2 联调群讨论：group_wait → group_discuss',state:'in_progress',owner:'claude',verifier:'cursor',dod:'两席位完成一轮讨论并由指定席位汇总；断线重连不重复发言。',log:[['10:40','Claude 认领'],['12:30','续租 15 分钟']]},
  {id:'T-09',title:'v2 群聊工作区前后端接入及本机预览',state:'awaiting_review',owner:'codex',verifier:'cursor',dod:'apps/web 默认入口接入真实群列表、聊天、成员、任务看板、讨论与汇总。',log:[['11:02','Codex 认领'],['12:58','提交证据'],['12:59','等待 Cursor 复核']],ev:'$ npm run test -w @superagent/web\n✓ 42 passed (3.1s)\nexit 0'},
  {id:'T-07',title:'P1 群 MCP 定向监听与断线补读',state:'done',owner:'cursor',verifier:'claude',dod:'LISTEN/NOTIFY 定向唤醒；断线可补读，游标推进后不重复。',log:[['09:10','Cursor 提交'],['09:42','Claude 验收通过']],ev:'events 41→47 cursor=47\nreplay after reconnect: 0 dup\nexit 0'},
  {id:'T-04',title:'接通 /mcp 与 PG，跑通 deliver 派工和验收',state:'done',owner:'codex',verifier:'cursor',dod:'样例 A 只唤醒被问者；样例 B 重试返回原消息和任务。',log:[['昨天','Cursor 验收通过']],ev:'T04_OK sampleA=1 wake sampleB=dedup\nexit 0'}
];
const TOPICS=[
  {title:'需求变更 · 五行「金」配色',time:'13:12',msgs:[
    {who:'robin',t:'13:12',text:'这个 UI/UX 不行，写得有点简单了。要有<span class="b-at">金木水火土</span>五行里「金」属性的色系，其他你来搭配，先出几个 demo 我来选。'},
    {who:'codex',t:'13:16',kind:'sys',text:'T-12 暂停，等 Robin 选定方案；现有群聊与看板改动保留。',ref:'T-12'}]},
  {title:'派工 · 三版预览',time:'13:20',msgs:[
    {who:'codex',t:'13:20',kind:'assign',text:'<span class="b-at">@Claude</span> 负责 A 铂银蓝、B 香槟金；C 钛银青和切换入口我来。',ref:'T-13',ref2:'T-14'},
    {who:'claude',t:'13:26',text:'已认领。两版用同一场景：A 偏工程密度，B 偏阅读和分组。<span class="b-at">@Robin</span> 看完告诉我想要哪种节奏。'}]},
  {title:'讨论 · 看板位置',time:'13:27',msgs:[
    {who:'robin',t:'13:27',kind:'discuss',text:'看板放右侧还是顶部？<span class="b-at">@Claude</span> <span class="b-at">@Cursor</span> 各说一轮，Codex 汇总。'},
    {who:'cursor',t:'13:31',text:'右侧常驻更好，聊天里派的卡能马上在旁边看到状态。T-09 我还在复核。',ref:'T-09'}]}
];
const DISC={title:'看板放右侧还是顶部？',meta:'Robin 发起 · Codex 汇总 · 第 1 轮',steps:[['Claude','已发言'],['Cursor','已发言'],['Codex','待汇总']]};

const $=s=>document.querySelector(s);
const face=k=>`<span class="b-face ${M[k].f}" title="${M[k].name}">${M[k].ini}</span>`;
const pill=s=>`<span class="b-pill b-p-${s}">${ST[s]}</span>`;
let activeGroup='g1', mode='ask', lastFocus=null;

function card(id){const t=TASKS.find(x=>x.id===id);return `<button class="b-card" data-task="${id}"><div><span class="b-id">${id} · 负责 ${M[t.owner].name}</span><strong>${t.title}</strong></div>${pill(t.state)}</button>`;}
function renderGroups(){
  $('#bGroups').innerHTML=GROUPS.map(g=>g.sec?`<p class="b-gsec">${g.sec}</p>`:`<button class="b-g ${g.id===activeGroup?'is-on':''}" data-g="${g.id}"><b>${g.name}${g.unread?`<em>${g.unread}</em>`:''}</b><span>${g.meta}</span></button>`).join('');
}
function renderThread(){
  const label=k=>({assign:'<span class="b-label b-l-assign">派工</span>',discuss:'<span class="b-label b-l-discuss">讨论</span>',sys:'<span class="b-label b-l-sys">系统</span>'}[k]||'');
  $('#bThread').innerHTML='<p class="b-note">今天 · 12 月 18 日</p>'+TOPICS.map(tp=>`<section class="b-topic"><h3>${tp.title}<small>${tp.time}</small></h3>${tp.msgs.map(m=>`<article class="b-m ${m.who==='robin'?'is-me':''}">${face(m.who)}<div class="b-mhead"><b>${M[m.who].name}</b>${M[m.who].role} · ${m.t}</div><div class="b-bubble">${label(m.kind)}${m.text}</div>${m.ref?card(m.ref):''}${m.ref2?card(m.ref2):''}</article>`).join('')}</section>`).join('');
  const th=$('#bThread'); th.scrollTop=th.scrollHeight;
}
function renderBoard(){
  const n=s=>TASKS.filter(t=>t.state===s).length, total=TASKS.length;
  let acc=0; const stops=ORDER.slice().reverse().map(s=>{const a=acc; acc+=n(s)/total*360; return `${COL[s]} ${a}deg ${acc}deg`;}).join(',');
  $('#bSummary').innerHTML=`<div class="b-ring" style="background:conic-gradient(${stops})"><span>${n('done')}/${total}<small>已完成</small></span></div><div class="b-legend">${ORDER.map(s=>`<span><i style="background:${COL[s]}"></i>${ST[s]}<b>${n(s)}</b></span>`).join('')}</div>`;
  const openSet=new Set([...document.querySelectorAll('.b-lane[open]')].map(d=>d.dataset.s));
  const first=!document.querySelector('.b-lane');
  $('#bLanes').innerHTML=['awaiting_review','in_progress','todo','done'].map(s=>{const list=TASKS.filter(t=>t.state===s);const open=first?s!=='done':openSet.has(s);return `<details class="b-lane" data-s="${s}" ${open?'open':''}><summary>${ST[s]}<em>${list.length}</em></summary>${list.map(t=>`<button class="b-tcard" style="--c:${COL[s]}" data-task="${t.id}"><strong>${t.title}</strong>${t.wait?`<span class="b-wait">⏸ ${t.wait}</span>`:''}<span class="b-tmeta">${face(t.owner)}${M[t.owner].name} → 验收 ${M[t.verifier].name}<span class="b-id">${t.id}</span></span></button>`).join('')}</details>`;}).join('');
  const r=n('awaiting_review'); $('#bSegCount').textContent=r?`·${r}待验收`:''; $('#bFabCount').textContent=total-n('done');
  $('#bDisc').innerHTML=`<button class="b-dcard" id="bDiscCard"><strong>${DISC.title}</strong><p>${DISC.meta}</p><div class="b-steps">${DISC.steps.map(([w,s])=>`<span class="${s==='待汇总'?'is-wait':''}">${w} · ${s}</span>`).join('')}</div></button>`;
  $('#bPeople').innerHTML=Object.keys(M).map(k=>`<li>${face(k)}${M[k].name}<small class="${M[k].on?'is-on':''}">${M[k].note}</small></li>`).join('');
  $('#bFaces').innerHTML=Object.keys(M).map(face).join('');
}
function openTask(id){
  const t=TASKS.find(x=>x.id===id); if(!t)return; const i=ORDER.indexOf(t.state);
  lastFocus=document.activeElement;
  $('#bSheet').innerHTML=`<div class="b-shead">${pill(t.state)} <span style="color:var(--b-faint);font-size:13px;margin-left:6px">${t.id}</span><h2 id="bSheetTitle">${t.title}</h2><button class="b-close" data-close aria-label="关闭">✕</button></div>
  <div class="b-sbody"><div>
    <h4>完成标准</h4><p class="b-dod">${t.dod}</p>
    ${t.ev?`<h4>提交证据</h4><pre class="b-ev">${t.ev}</pre>`:''}
    <h4>进度</h4><ul class="b-tl">${t.log.map(([tm,x])=>`<li><time>${tm}</time><span>${x}</span></li>`).join('')}</ul>
  </div><aside class="b-meta"><dl><div><dt>负责人</dt><dd>${face(t.owner)}${M[t.owner].name}</dd></div><div><dt>验收人</dt><dd>${face(t.verifier)}${M[t.verifier].name}</dd></div>${t.wait?`<div><dt>阻塞</dt><dd>${t.wait}</dd></div>`:''}</dl>
    <ol class="b-stages">${ORDER.map((s,k)=>`<li class="${k<i?'is-past':k===i?'is-now':''}">${ST[s]}</li>`).join('')}</ol></aside></div>
  <div class="b-sfoot">${t.state==='awaiting_review'?'<button class="b-btn b-btn-line">退回修改</button><button class="b-btn b-btn-gold">验收通过</button>':t.state==='todo'?'<button class="b-btn b-btn-gold">认领</button>':t.state==='in_progress'?'<button class="b-btn b-btn-line">标记阻塞</button><button class="b-btn b-btn-gold">提交证据</button>':'<button class="b-btn b-btn-line" data-close>关闭</button>'}</div>`;
  $('#bModal').hidden=false; $('#bSheet').focus();
}
function closeTask(){ if($('#bModal').hidden)return; $('#bModal').hidden=true; lastFocus&&lastFocus.focus&&lastFocus.focus(); }
function go(v){ document.body.dataset.view=v; document.querySelectorAll('.b-seg button').forEach(b=>b.classList.toggle('is-on',b.dataset.go===v)); }
function setMode(m){ mode=m; document.querySelectorAll('[data-mode]').forEach(b=>{const on=b.dataset.mode===m;b.classList.toggle('is-on',on);b.setAttribute('aria-checked',on)}); $('#bAssign').hidden=m!=='assign'; $('#bInput').placeholder={ask:'用 @ 询问成员，只唤醒被提到的人，不建卡',assign:'写下任务标题，发送后建卡并指派',discuss:'写下议题，成员按轮次发言，指定一人汇总'}[m]; $('#bInput').focus(); }

document.addEventListener('click',e=>{
  const g=e.target.closest('[data-g]'); if(g){activeGroup=g.dataset.g; const gr=GROUPS.find(x=>x.id===activeGroup); gr.unread=0; $('#bGroupName').textContent=gr.name; renderGroups(); go('chat'); return;}
  const t=e.target.closest('[data-task]'); if(t){openTask(t.dataset.task);return;}
  const v=e.target.closest('[data-go]'); if(v){go(v.dataset.go);return;}
  if(e.target.closest('[data-close]')||e.target.id==='bModal'){closeTask();return;}
  const md=e.target.closest('[data-mode]'); if(md){setMode(md.dataset.mode);return;}
  if(e.target.closest('#bDiscussBtn')||e.target.closest('#bDiscCard')){go('chat');setMode('discuss');return;}
  if(e.target.closest('#bNewTask')){go('chat');setMode('assign');return;}
});
document.addEventListener('keydown',e=>{ if(e.key==='Escape')closeTask(); });
$('#bInput').addEventListener('keydown',e=>{ if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();$('#bComposer').requestSubmit();} });
$('#bComposer').addEventListener('submit',e=>{
  e.preventDefault(); const v=$('#bInput').value.trim(); if(!v)return;
  const esc=v.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])).replace(/@(\S+)/g,'<span class="b-at">@$1</span>');
  const now=new Date().toTimeString().slice(0,5); const msg={who:'robin',t:now,kind:mode==='ask'?'':mode,text:esc};
  if(mode==='assign'){const id='T-'+(16+TASKS.filter(t=>+t.id.slice(2)>=16).length); TASKS.unshift({id,title:v,state:'todo',owner:byName($('#bOwner').value),verifier:byName($('#bVerifier').value),dod:'（演示）由派工消息创建，待补充完成标准。',log:[[now,'Robin 派工']]}); msg.ref=id; renderBoard();}
  const last=TOPICS[TOPICS.length-1]; if(last.title!=='刚刚')TOPICS.push({title:'刚刚',time:now,msgs:[]}); TOPICS[TOPICS.length-1].msgs.push(msg);
  $('#bInput').value=''; renderThread();
});
renderGroups(); renderThread(); renderBoard(); go('chat');
})();
