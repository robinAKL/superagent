/* 预览 A · 铂银蓝 —— 静态演示数据，不连接 PG */
(function(){
const M={
  robin:{name:'Robin',ini:'R',role:'群主',cls:'a-av-h',on:1},
  codex:{name:'Codex',ini:'Cx',role:'Agent',cls:'a-av-codex',on:1},
  claude:{name:'Claude',ini:'Cl',role:'Agent',cls:'a-av-claude',on:1},
  cursor:{name:'Cursor',ini:'Cu',role:'Agent',cls:'a-av-cursor',on:0}
};
const GROUPS=[
  {id:'g1',name:'Superagent v2',meta:'Codex：T-13 / T-14 已建卡',unread:0},
  {id:'g2',name:'Link 连接恢复方案',meta:'Claude：重连不重发已验证',unread:2},
  {id:'g3',name:'PG 迁移与鉴权',meta:'Cursor：跨租户 403 复核通过',unread:0},
  {id:'g4',name:'设计评审 · 五行金',meta:'Robin：先出 demo 我来选',unread:5},
  {id:'g5',name:'发布 v2.1',meta:'待 plan-start',unread:0}
];
const ST={todo:'待办',in_progress:'进行中',awaiting_review:'待验收',done:'完成'};
const ORDER=['todo','in_progress','awaiting_review','done'];
const TASKS=[
  {id:'T-13',title:'金系群聊预览 A/B · 铂银蓝与香槟金',state:'in_progress',owner:'claude',verifier:'cursor',dod:'在 public/metal/ 新建 a.html、b.html。A 铂银蓝紧凑分栏，B 香槟金暖白留白分组；同一中文群聊场景；可看任务详情，窄屏直达看板。',log:[['13:20','Codex 创建，指派 Claude'],['13:24','Claude 认领（attempt 有效 15 分钟）']],ev:null},
  {id:'T-14',title:'金系群聊预览 C · 钛银青与三版切换入口',state:'todo',owner:'codex',verifier:'claude',dod:'新增 c.html 与 index.html 三版切换入口，不改正式页。',log:[['13:20','Codex 创建']],ev:null},
  {id:'T-12',title:'按 Agent Room 优化群聊浅色布局与常驻任务看板',state:'todo',owner:'codex',verifier:'cursor',dod:'群聊默认浅色，桌面聊天和分状态看板同时可见，可新建任务、查看进度，窄屏直达看板。',log:[['12:40','Codex 认领'],['13:16','等待：Robin 先选 A/B/C 方案']],ev:null,wait:'等待 Robin 选定预览方案'},
  {id:'T-09',title:'v2 群聊工作区前后端接入及本机预览',state:'awaiting_review',owner:'codex',verifier:'cursor',dod:'apps/web 默认入口接入真实群列表、聊天、成员、任务看板、讨论与汇总。',log:[['11:02','Codex 认领'],['12:58','提交证据：Vite 5173 + 隔离 PG'],['12:59','等待 Cursor 复核']],ev:'$ npm run test -w @superagent/web\n✓ 42 passed (3.1s)\nexit 0'},
  {id:'T-08',title:'Link v2 联调群讨论：group_wait → group_discuss',state:'in_progress',owner:'claude',verifier:'cursor',dod:'两席位完成一轮讨论并由指定席位汇总；断线重连不重复发言。',log:[['10:40','Claude 认领'],['12:30','续租 15 分钟']],ev:null},
  {id:'T-07',title:'P1 群 MCP 定向监听与断线补读',state:'done',owner:'cursor',verifier:'claude',dod:'LISTEN/NOTIFY 定向唤醒；断线可补读，游标推进后不重复。',log:[['09:10','Cursor 提交'],['09:42','Claude 验收：done']],ev:'events 41→47 cursor=47\nreplay after reconnect: 0 dup\nexit 0'},
  {id:'T-04',title:'接通 /mcp 与 PG，跑通 deliver 派工和验收',state:'done',owner:'codex',verifier:'cursor',dod:'样例 A 只唤醒被问者；样例 B 重试返回原消息和任务。',log:[['昨天','Cursor 验收：done']],ev:'T04_OK sampleA=1 wake sampleB=dedup\nexit 0'},
  {id:'T-15',title:'整理五行配色 token 与对比度表',state:'todo',owner:'cursor',verifier:'claude',dod:'输出金系 token、WCAG 对比度和禁用搭配。',log:[['13:25','Robin 派工']],ev:null}
];
const MSGS=[
  {day:'今天'},
  {who:'robin',t:'13:12',kind:'ask',text:'这个 UI/UX 不行，写得有点简单了。要有 <span class="a-at">金木水火土</span> 五行里「金」属性的色系，其他你来搭配，先出几个 demo 我来选。'},
  {who:'codex',t:'13:16',kind:'sys',text:'T-12 暂停：等待 Robin 选定预览方案，已保留现有群聊与看板改动。'},
  {who:'codex',t:'13:20',kind:'assign',text:'<span class="a-at">@Claude</span> 负责 A 铂银蓝、B 香槟金两版；C 钛银青和切换入口我来。',ref:'T-13'},
  {who:'codex',t:'13:20',kind:'assign',cont:1,text:'C 版与三版切换入口。',ref:'T-14'},
  {sys:'Claude 认领 T-13 · 13:24'},
  {who:'claude',t:'13:26',kind:'ask',text:'<span class="a-at">@Robin</span> 两版用同一场景：A 偏工程师的密度，B 偏阅读和分组。看板常驻右侧，窄屏底部可直达。'},
  {who:'robin',t:'13:27',kind:'discuss',text:'顺便讨论一下：看板放右侧还是顶部？<span class="a-at">@Claude</span> <span class="a-at">@Cursor</span> 各说一轮，Codex 汇总。'},
  {who:'cursor',t:'13:31',kind:'ask',text:'T-09 证据我在复核，Vite 预览可打开，等隔离 PG 回放后给结论。',ref:'T-09'}
];
const DISC={title:'看板放右侧还是顶部？',by:'Robin',summarizer:'Codex',rounds:[['Claude','已发言'],['Cursor','已发言'],['Codex','待汇总']]};

const $=s=>document.querySelector(s);
const av=k=>`<span class="a-av ${M[k].cls}" data-on="${M[k].on}" title="${M[k].name}">${M[k].ini}</span>`;
let tab='all', activeGroup='g1', mode='ask', lastFocus=null;

function renderGroups(){
  $('#aGroups').innerHTML=GROUPS.map(g=>`<li><button class="${g.id===activeGroup?'is-on':''}" data-g="${g.id}"><span class="a-gav">${g.name[0]}</span><span class="a-gname">${g.name}</span>${g.unread?`<span class="a-unread">${g.unread}</span>`:''}<span class="a-gmeta">${g.meta}</span></button></li>`).join('');
}
function renderMembers(){ $('#aMembers').innerHTML=Object.keys(M).map(av).join(''); }
function kindTag(k){return {assign:'<span class="a-kind a-kind-assign">派工</span>',ask:'',discuss:'<span class="a-kind a-kind-discuss">讨论</span>',sys:'<span class="a-kind a-kind-sys">系统</span>'}[k]||'';}
function taskRef(id){const t=TASKS.find(x=>x.id===id);return `<button class="a-ref" data-task="${id}"><span class="a-id">${id}</span><span class="a-rt">${t.title}</span><span class="a-st a-st-${t.state}">${ST[t.state]}</span></button>`;}
function renderThread(){
  $('#aThread').innerHTML=MSGS.map(m=>{
    if(m.day)return `<div class="a-day">${m.day}</div>`;
    if(m.sys)return `<div class="a-sysline">· ${m.sys}</div>`;
    const p=M[m.who];
    return `<article class="a-msg ${m.cont?'is-cont':''}">${av(m.who)}${m.cont?'':`<div class="a-who"><b>${p.name}</b><span class="a-role">${p.role}</span><time>${m.t}</time></div>`}<p class="a-text">${kindTag(m.kind)}${m.text}</p>${m.ref?taskRef(m.ref):''}</article>`;
  }).join('');
  const th=$('#aThread'); th.scrollTop=th.scrollHeight;
}
function renderBoard(){
  const n=s=>TASKS.filter(t=>t.state===s).length, total=TASKS.length;
  const col={todo:'#9AA4B2',in_progress:'#2C5A88',awaiting_review:'#C79A3A',done:'#2F7A55'};
  $('#aProgress').innerHTML=`<div class="a-bar">${ORDER.map(s=>`<i style="width:${n(s)/total*100}%;background:${col[s]}"></i>`).join('')}</div><p>完成 ${n('done')}/${total} · 待验收 ${n('awaiting_review')} · 进行中 ${n('in_progress')}</p>`;
  $('#aTabs').innerHTML=[['all','全部',total],...ORDER.map(s=>[s,ST[s],n(s)])].map(([k,l,c])=>`<button role="tab" aria-selected="${tab===k}" data-tab="${k}">${l}<b>${c}</b></button>`).join('');
  const groups=tab==='all'?ORDER:[tab];
  $('#aTasks').innerHTML=groups.map(s=>{
    const list=TASKS.filter(t=>t.state===s); if(!list.length)return '';
    return (tab==='all'?`<h4><span class="a-st a-st-${s}">${ST[s]}</span>${list.length}</h4>`:'')+list.map(t=>`<li><button class="a-task" data-task="${t.id}"><span class="a-id">${t.id}</span><span class="a-tt">${t.title}</span>${av(t.owner)}<span class="a-tm">${t.wait?'⏸ '+t.wait:`负责 ${M[t.owner].name} · 验收 ${M[t.verifier].name}`}</span></button></li>`).join('');
  }).join('');
  $('#aBadge').textContent=n('awaiting_review')||'';
  $('#aDiscussion').innerHTML=`<button class="a-disc" id="aDiscCard"><b>${DISC.title}</b><p>${DISC.by} 发起 · ${DISC.summarizer} 汇总 · 第 1 轮</p><div class="a-rounds">${DISC.rounds.map(([w,s])=>`<span class="${s==='待汇总'?'is-wait':''}">${w} ${s}</span>`).join('')}</div></button>`;
}
function openTask(id){
  const t=TASKS.find(x=>x.id===id); if(!t)return;
  const i=ORDER.indexOf(t.state);
  lastFocus=document.activeElement;
  $('#aDrawer').innerHTML=`<div class="a-dhead"><div style="flex:1"><span class="a-st a-st-${t.state}">${ST[t.state]}</span> <span class="a-id" style="font-family:var(--a-mono);font-size:12px;color:var(--a-muted)">${t.id}</span><h2>${t.title}</h2></div><button class="a-icon" data-close aria-label="关闭">✕</button></div>
  <div class="a-dbody">
    <ol class="a-flow">${ORDER.map((s,k)=>`<li class="${k<i?'is-past':k===i?'is-now':''}">${ST[s]}</li>`).join('')}</ol>
    <dl class="a-kv" style="margin-top:14px"><dt>负责人</dt><dd>${av(t.owner)}${M[t.owner].name}</dd><dt>验收人</dt><dd>${av(t.verifier)}${M[t.verifier].name}</dd>${t.wait?`<dt>阻塞</dt><dd>${t.wait}</dd>`:''}</dl>
    <div class="a-sec">完成标准</div><p class="a-dod">${t.dod}</p>
    ${t.ev?`<div class="a-sec">提交证据</div><pre class="a-ev">${t.ev}</pre>`:''}
    <div class="a-sec">进度记录</div><ul class="a-log">${t.log.map(([tm,x])=>`<li><time>${tm}</time>${x}</li>`).join('')}</ul>
  </div>
  <div class="a-dfoot">${t.state==='awaiting_review'?'<button class="a-btn a-btn-ghost">退回</button><button class="a-btn a-btn-primary">验收通过</button>':t.state==='todo'?'<button class="a-btn a-btn-primary">认领</button>':t.state==='in_progress'?'<button class="a-btn a-btn-ghost">标记阻塞</button><button class="a-btn a-btn-primary">提交证据</button>':'<button class="a-btn a-btn-ghost" data-close>关闭</button>'}</div>`;
  $('#aDrawer').setAttribute('aria-hidden','false'); $('#aScrim').hidden=false; $('#aDrawer').focus();
}
function closeTask(){ $('#aDrawer').setAttribute('aria-hidden','true'); $('#aScrim').hidden=true; lastFocus&&lastFocus.focus&&lastFocus.focus(); }
function go(v){ document.body.dataset.view=v; document.querySelectorAll('.a-tabbar button').forEach(b=>b.classList.toggle('is-on',b.dataset.go===v)); }

document.addEventListener('click',e=>{
  const g=e.target.closest('[data-g]'); if(g){activeGroup=g.dataset.g; const gr=GROUPS.find(x=>x.id===activeGroup); gr.unread=0; $('#aGroupName').textContent=gr.name; renderGroups(); go('chat'); return;}
  const t=e.target.closest('[data-task]'); if(t){openTask(t.dataset.task);return;}
  const tb=e.target.closest('[data-tab]'); if(tb){tab=tb.dataset.tab;renderBoard();return;}
  const v=e.target.closest('[data-go]'); if(v){go(v.dataset.go);return;}
  if(e.target.closest('[data-close]')||e.target.id==='aScrim'){closeTask();return;}
  const md=e.target.closest('[data-mode]'); if(md){mode=md.dataset.mode; document.querySelectorAll('[data-mode]').forEach(b=>{b.classList.toggle('is-on',b===md);b.setAttribute('aria-checked',b===md)}); $('#aInput').placeholder={ask:'@Claude 询问（只唤醒被 @ 的成员，不建卡）',assign:'输入任务标题，发送后建卡并指派',discuss:'输入讨论议题，成员轮流发言后汇总'}[mode]; $('#aInput').focus(); return;}
  if(e.target.closest('#aDiscussBtn')||e.target.closest('#aDiscCard')){document.querySelector('[data-mode="discuss"]').click();return;}
  if(e.target.closest('#aNewTask')){go('chat');document.querySelector('[data-mode="assign"]').click();return;}
});
document.addEventListener('keydown',e=>{ if(e.key==='Escape')closeTask(); });
$('#aInput').addEventListener('keydown',e=>{ if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();$('#aComposer').requestSubmit();} });
$('#aComposer').addEventListener('submit',e=>{
  e.preventDefault(); const v=$('#aInput').value.trim(); if(!v)return;
  const esc=v.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])).replace(/@(\S+)/g,'<span class="a-at">@$1</span>');
  const now=new Date().toTimeString().slice(0,5);
  if(mode==='assign'){const id='T-'+(16+TASKS.filter(t=>+t.id.slice(2)>=16).length); TASKS.unshift({id,title:v,state:'todo',owner:'cursor',verifier:'claude',dod:'（演示）由派工消息创建，待补充完成标准。',log:[[now,'Robin 派工']],ev:null}); MSGS.push({who:'robin',t:now,kind:'assign',text:esc,ref:id}); renderBoard();}
  else MSGS.push({who:'robin',t:now,kind:mode,text:esc});
  $('#aInput').value=''; renderThread();
});
renderGroups(); renderMembers(); renderThread(); renderBoard(); go('chat');
})();
