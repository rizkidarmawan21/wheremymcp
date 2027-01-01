{
const $=id=>document.getElementById(id);
const ic=n=>`<svg class="i" aria-hidden="true"><use href="#${n}"/></svg>`;
const still=matchMedia("(prefers-reduced-motion:reduce)");

/* Theme */
$("theme").onclick=()=>{const r=document.documentElement,t=r.dataset.theme==="dark"?"light":"dark";r.dataset.theme=t;try{localStorage.setItem("wmm-theme",t)}catch{}};

/* Dashboard preview, rebuilt from the product's own pages (web/src). Call counts, badges and the two-server setup are the ones in the repository's test-instance screenshot; names, arguments and times are sample data. */
const ok=[...Array(16).fill(0),24,19,13,7,20,15,9,23,16,11,24,17,12,6];
const bad=[...Array(16).fill(0),6,4,3,2,5,3,2,5,4,2,5,4,3,2];
const nav=[["",[["overview","Overview","house"]]],["Sources",[[0,"MCP servers","server"],[0,"Tools","wrench"],[0,"Accounts","key-round"],[0,"Skills","book-open"]]],["Access",[[0,"Agent clients","square-terminal"],["profiles","Profiles","users"],["approvals","Approvals","stamp"]]],["Instance",[["audit","Audit log","activity"],[0,"Backups","archive"],[0,"Security","shield"]]],["",[[0,"Guide","circle-help"],[0,"Settings","settings"],[0,"Dark theme","moon"],[0,"Log out","log-out"]]]];
const names={overview:"Overview",profiles:"Profiles",approvals:"Approvals",audit:"Audit log"};
const sets=[["Docs",["search","get_page","create_page","update_page","delete_page"]],["GitHub",["list_repositories","list_issues","get_file","create_issue","comment_issue"]]];
const fresh=()=>({page:"overview",days:30,tab:0,request:"",stopped:false,dialog:"",grant:[1,1],pick:[1,1],events:[["tool.call","ok","github__get_file","Dec 22, 2:38 PM","212 ms"],["tool.call","ok","docs__search","Dec 22, 2:36 PM","148 ms"],["tool.call","no","docs__update_page","Dec 22, 1:52 PM","3 ms"],["tool.call","ok","github__list_issues","Dec 22, 1:50 PM","187 ms"],["tool.call","ok","github__create_issue","Dec 22, 11:17 AM","241 ms"],["tool.call","ok","docs__get_page","Dec 22, 11:15 AM","126 ms"],["tool.call","ok","docs__search","Dec 22, 11:15 AM","139 ms"],["tool.call","ok","github__get_file","Dec 21, 6:04 PM","205 ms"],["tool.call","no","docs__delete_page","Dec 21, 5:58 PM","2 ms"],["tool.call","ok","github__comment_issue","Dec 21, 5:41 PM","233 ms"],["tool.call","ok","github__list_issues","Dec 21, 5:40 PM","171 ms"]]});
let S=fresh();
const status=s=>s==="no"?`<span class="tag">${ic("triangle-alert")}Denied</span>`:`<span class="tag ok">${ic("circle-check")}Succeeded</span>`;
const active=`<span class="tag ok">${ic("circle-check")}Active</span>`;
const log=(a,r,d,ms="",who="Client: Codex")=>S.events.unshift([a,r,d,"Dec 22, 2:41 PM",ms,who,1]);
const chart=W=>{
 const n=S.days,pad=n===90?Array(60).fill(0):[],a=[...pad,...ok].slice(-n),b=[...pad,...bad].slice(-n),H=248,L=32,B=30,x=i=>L+i*(W-L-8)/(n-1),y=v=>5+(H-B-5)*(1-v/24);
 // Monotone curve, so a line never dips below a real value
 const path=v=>{let d=`M${x(0)} ${y(v[0])}`;const s=i=>i<=0||i>=n-1||(v[i]-v[i-1])*(v[i+1]-v[i])<=0?0:(v[i+1]-v[i-1])/2;for(let i=1;i<n;i++){const h=(x(i)-x(i-1))/3;d+=`C${x(i-1)+h} ${y(v[i-1]+s(i-1)/3)} ${x(i)-h} ${y(v[i]-s(i)/3)} ${x(i)} ${y(v[i])}`}return d};
 const lab=i=>new Date(2026,11,22-(n-1-i)).toLocaleDateString("en",{month:"short",day:"numeric"}),k=Math.min(n,Math.max(3,Math.floor(W/95)));
 const area=v=>`${path(v)}V${y(0)}H${x(0)}Z`;
 return `<svg class="g" viewBox="0 0 ${W} ${H}" role="img" aria-label="Calls per day for the last ${n} days"><defs>${[["sg","fg"],["fg","bad"]].map(([i,c])=>`<linearGradient id="${i}" x2="0" y2="1"><stop offset=".05" stop-color="var(--${c})" stop-opacity=".4"/><stop offset=".95" stop-color="var(--${c})" stop-opacity=".04"/></linearGradient>`).join("")}</defs>
${[0,6,12,18,24].map(v=>`<line x1="${L}" x2="${W-8}" y1="${y(v)}" y2="${y(v)}"/><text x="${L-8}" y="${y(v)+4}" text-anchor="end">${v}</text>`).join("")}${[...Array(k)].map((_,j)=>{const i=Math.round(j*(n-1)/(k-1));return `<text x="${x(i)}" y="${H-7}" text-anchor="${j?j===k-1?"end":"middle":"start"}">${lab(i)}</text>`}).join("")}
<g class="wipe"><path class="sa" d="${area(a)}"/><path class="s" d="${path(a)}"/><path class="fa" d="${area(b)}"/><path class="f" d="${path(b)}"/></g></svg>`;
};
const ph=(t,x="")=>`<div class="ph"><p>${t}</p><span>${x}</span></div>`,re=`<span class="mini sq">${ic("refresh-cw")}</span>`;
const count=(n,w)=>`${n} ${w}${n===1?"":"s"}`,given=g=>sets.reduce((n,s,i)=>n+(g[i]?s[1].length:0),0);
const views={
 overview:W=>ph("What your agents can reach through this gateway, and what they have been doing.",re)+(S.stopped?`<p class="stop">The gateway is stopped<span>Agents cannot call any provider tool.</span></p>`:"")+`<div class="stats">${[["Calls in 7 days",134,ic("trending-up")+"+2%","See every call","132 in the week before",1],["Failed or denied",25,"19% of calls","Find out why","In the last 7 days",1],["Tools enabled",10,"of 10","Every tool is on","From 2 servers"],["Active clients",1,"of 1","Manage clients","Each has its own token"]].map(s=>`<div class="card"><div><div><p>${s[0]}</p><b>${s[1]}</b></div><span class="tag">${s[2]}</span></div><div style="display:block">${s[5]?`<button class="lnk" type="button" data-go="audit">${s[3]}</button>`:`<span class="lnk">${s[3]}</span>`}<p>${s[4]}</p></div></div>`).join("")}</div>
<div class="card chart"><div class="chead"><div><p>Are calls getting through?</p><p class="key"><span><i></i>${S.days===7?109:216} succeeded</span><span><i class="f"></i>${S.days===7?25:50} failed or denied</span></p></div><div class="seg" role="group" aria-label="Period">${[7,30,90].map(d=>`<button type="button" data-days="${d}" aria-pressed="${d===S.days}">${d} days</button>`).join("")}</div></div>${chart(W)}</div>
<div class="lists"><div><div class="tl" role="group" aria-label="List"><button type="button" data-tab="0" aria-pressed="${!S.tab}">Servers <span class="tag">2</span></button><button type="button" data-tab="1" aria-pressed="${!!S.tab}">Recent events</button></div><span class="mini wide">${ic("plus")}Add a server</span></div>
<div class="tbl"><table>${S.tab?`<thead><tr><th>Event</th><th>Result</th><th class="r">When</th></tr></thead><tbody>${S.events.slice(0,8).map(e=>`<tr><td class="mono">${e[0]}</td><td>${status(e[1])}</td><td class="r muted">${e[3]}</td></tr>`).join("")}`:`<thead><tr><th>Server</th><th>Status</th><th class="wide">Write and delete</th></tr></thead><tbody>${[["GitHub","https://github.example.com/mcp","Run directly"],["Docs","https://docs.example.com/mcp","Need approval"]].map(s=>`<tr><td><b>${s[0]}</b><small class="mono">${s[1]}</small></td><td>${active}</td><td class="wide">${s[2]}</td></tr>`).join("")}`}</tbody></table></div></div>`,
 profiles:()=>ph("A profile is a set of tools. Every client that uses it can call those tools and nothing else.",re+`<span class="mini solid">${ic("plus")}New profile</span>`)+`<div class="pgrid"><div class="card pcard"><div><div><h3>Default</h3><p class="muted">${count(given(S.grant),"tool")}, 1 client</p></div><span class="tag sec">Built-in</span></div><p class="muted">${sets.filter((s,i)=>S.grant[i]).map(s=>s[0]).join(", ")||"No tools. Clients of this profile cannot call anything."}</p><div class="row"><button class="mini solid sm" type="button" data-edit>Edit tools</button><span class="mini sm">Copy</span></div></div></div>`,
 approvals:()=>ph("Calls that an agent may not make on its own wait here. Write and delete tools do, unless their server lets them run directly.")+(!S.request?`<div class="empty"><span>${ic("stamp")}</span><b>No call is waiting</b><p>When an agent makes a call that needs your approval, it appears here by itself.</p></div>`:`<div class="card req"><h3>Docs: delete_page <span class="tag bad">Delete</span></h3><p class="muted">From Codex, just now</p><pre>{
  "page": "old-roadmap"
}</pre>${S.request==="wait"?`<div class="row"><button class="mini" type="button" data-do="reject">Reject</button><button class="mini del" type="button" data-do="approve">Approve</button></div>`:`<p class="muted">${S.request==="approve"?"Approved. Ask the agent to repeat the same call within 5 minutes.":"Rejected."}</p>`}</div>`)+`<p class="hand">Approve a call by hand</p>`,
 audit:()=>ph("Who did what, and whether it was allowed. Arguments and results are never recorded.",`<span class="mini">${ic("funnel")}Filter</span>`)+`<div class="tbl"><table><thead><tr><th>Event</th><th>Result</th><th class="wide">Who</th><th class="wide">Details</th><th class="wide r">Duration</th></tr></thead><tbody>${S.events.slice(0,12).map(e=>`<tr${e[6]?' class="new"':""}><td>${e[0]}<small>${e[3]}</small></td><td>${status(e[1])}</td><td class="wide">${e[5]||"Client: Codex"}</td><td class="wide">${e[2]}</td><td class="wide r">${e[4]}</td></tr>`).join("")}</tbody></table></div>`
};
const dialogs={
 edit:()=>`<div class="card dlg wide" role="group" aria-label="Tools of Default"><h3>Tools of Default</h3><ul class="acc">${sets.map((s,i)=>`<li><input type="checkbox" data-pick="${i}" aria-label="All tools of ${s[0]}" ${S.pick[i]?"checked":""}><details><summary>${s[0]}<span>${S.pick[i]?5:0} of 5</span></summary><p>${s[1].join(", ")}</p></details></li>`).join("")}</ul><div class="row"><p>${count(given(S.pick),"tool")} selected</p><button class="mini" type="button" data-close>Cancel</button><button class="mini solid" type="button" data-save>Save access</button></div></div>`,
 stop:()=>`<div class="card dlg" role="group" aria-label="Stop all tool calls?"><h3>Stop all tool calls?</h3><p class="muted">Every agent loses access to provider tools at once, and pending approvals are removed. You can still use this dashboard.</p><div class="row"><button class="mini" type="button" data-close>Cancel</button><button class="mini del" type="button" data-stop>Stop gateway</button></div></div>`
};
const item=([k,t,i])=>`<li>${k?`<button type="button" data-go="${k}">${ic(i)}${t}${k==="approvals"?`<span class="count" hidden>1</span>`:""}</button>`:`<span>${ic(i)}${t}</span>`}</li>`;
const full=`<span class="brand"><span class="m"><svg viewBox="0 0 32 32" aria-hidden="true"><use href="#m"/></svg></span>WhereMyMCP</span>`+nav.map(([g,l])=>`<div class="grp">${g?`<small>${g}</small>`:""}<ul>${l.map(item).join("")}</ul></div>`).join("");
$("side").innerHTML=full;
const app=$("dash").firstElementChild;
const width=()=>Math.max(250,$("page").clientWidth-($("dash").classList.contains("mob")?66:98));
const badge=()=>{const c=$("side").querySelector(".count"),was=c.hidden;c.hidden=S.request!=="wait";if(was&&!c.hidden&&!still.matches)c.animate([{transform:"scale(0)"},{transform:"scale(1.3)"},{transform:"scale(1)"}],{duration:380,easing:"ease-out"})};
const show=(p=S.page,calm)=>{
 S.page=p;$("ptitle").textContent=names[p];app.classList.remove("open");
 $("side").querySelectorAll("button").forEach(b=>b.dataset.go===p?b.setAttribute("aria-current","page"):b.removeAttribute("aria-current"));
 const old=$("page"),el=old.cloneNode(false);el.classList.toggle("calm",!!calm);old.replaceWith(el);el.innerHTML=views[p](width());
 badge();$("dlg").innerHTML=S.dialog?dialogs[S.dialog]():"";$("dlg").hidden=!S.dialog;
 $("stop").innerHTML=S.stopped?`${ic("play")}Resume gateway`:`${ic("circle-stop")}Stop gateway`;$("stop").classList.toggle("solid",S.stopped);
};
// Scale the 1360 px canvas to the space there is; phones get the narrow layout at full size
let fitted=0;
const fit=()=>{const d=$("dash"),w=d.clientWidth;if(w===fitted)return;fitted=w;const m=w<700;d.classList.toggle("mob",m);d.style.height=(m?600:w*860/1360)+"px";d.style.aspectRatio="auto";app.style.cssText=m?`width:${w}px;height:600px`:`transform:scale(${w/1360})`;if(S.page==="overview"&&$("page").firstChild)show("overview",1)};
fit();

/* Player: one clock drives the tab progress and every step, so pausing freezes all of it */
let t=0,playing=!still.matches,inView=true,manual=false,scene=0,waits=[];
const hold=ms=>still.matches?Promise.resolve():new Promise(r=>waits.push([t+ms,r]));
const cur=$("cursor");
const spot=el=>{const d=$("dash").getBoundingClientRect(),r=el.getBoundingClientRect();return [r.left-d.left+r.width*.55,r.top-d.top+r.height*.6]};
const point=async(sel,act)=>{
 const el=$("dash").querySelector(sel);if(!el?.getClientRects().length)return act&&act();
 const pg=$("page");if(pg.contains(el)){const a=el.getBoundingClientRect(),b=pg.getBoundingClientRect();if(a.bottom>b.bottom-8)pg.scrollTop+=a.bottom-b.bottom+30}
 if(!still.matches){cur.hidden=false;const [x,y]=spot(el);cur.style.transform=`translate(${x}px,${y}px)`;await hold(780);cur.classList.add("down");await hold(150);cur.classList.remove("down")}
 act&&act();
};
const say=(who,h)=>{const d=document.createElement("p");d.innerHTML=`<b>${who}</b>${h}`;$("talk").replaceChildren(d);return d};
const you=x=>say("You",`<span>${x}</span>`),bot=x=>say("Codex",`<span>${x}</span>`);
const call=async(name,end="ok",note="",ms=1100)=>{say("Codex",`<i class="spin"></i><code>${name}</code>`);await hold(ms);say("Codex",`${ic(end==="ok"?"check":end==="wait"?"stamp":"x")}<code>${name}</code><span>${note||(end==="ok"?"Done":"Denied")}</span>`).className=end};
const scenes=[
 {n:"See every call",d:11000,async run(){
  show("overview");await hold(2000);you("Which issues are still open?");await hold(1500);await call("github__list_issues");log("tool.call","ok","github__list_issues","174 ms");
  await hold(1000);await point("[data-go=audit]",()=>show("audit"))}},
 {n:"Approve a delete",d:13500,async run(){
  show("approvals",1);await hold(900);you("Remove the old roadmap page.");await hold(1500);await call("docs__delete_page","wait","Waiting for your approval");S.request="wait";show("approvals",1);
  await hold(1900);await point("[data-do=approve]",()=>{S.request="approve";log("approval.create","ok","docs__delete_page","","owner");show("approvals",1)});
  await hold(1100);await call("docs__delete_page");log("tool.call","ok","docs__delete_page","163 ms");await hold(1000);bot("Done. The old roadmap page is gone.")}},
 {n:"Limit an agent",d:11500,async run(){
  show("profiles",1);await hold(900);bot("I can use 10 tools.");await hold(1200);await point("[data-edit]",()=>{S.dialog="edit";show("profiles",1)});
  await hold(900);await point("[data-pick='0']",()=>{S.pick[0]=0;show("profiles",1)});await hold(900);
  await point("[data-save]",()=>{S.grant=[...S.pick];S.dialog="";show("profiles",1)});await hold(800);bot("I can use 5 tools now. Docs is gone from my list.")}}
];
$("tabsx").innerHTML=scenes.map((s,i)=>`<button type="button" data-i="${i}">${s.n}<i></i></button>`).join("");
const btn=()=>{$("pp").innerHTML=ic(playing?"pause":"play");$("pp").setAttribute("aria-label",playing?"Pause the demo":"Play the demo")};
const bar=k=>$("tabsx").children[scene].lastChild.style.transform=`scaleX(${k})`;
const start=i=>{
 scene=i;t=0;waits=[];S=fresh();manual=false;cur.hidden=true;$("talk").innerHTML="";
 [...$("tabsx").children].forEach((b,j)=>{b.setAttribute("aria-pressed",j===i);b.lastChild.style.transform="scaleX(0)"});
 scenes[i].run();btn();
};
let last=performance.now();
const tick=now=>{
 const dt=Math.min(now-last,60);last=now;
 if(playing&&inView&&!document.hidden){t+=dt;bar(Math.min(1,t/scenes[scene].d));const due=waits.filter(w=>w[0]<=t);if(due.length){waits=waits.filter(w=>w[0]>t);due.forEach(w=>w[1]())}if(t>=scenes[scene].d)start((scene+1)%scenes.length)}
 requestAnimationFrame(tick);
};
// A real click or key inside the dashboard hands control to the visitor
const take=()=>{if(manual)return;manual=true;playing=false;waits=[];cur.hidden=true;$("talk").innerHTML="<p><span>You have control. Click around, or press play to watch again.</span></p>";btn()};
$("tabsx").onclick=e=>{const b=e.target.closest("button");if(b){playing=!still.matches;start(+b.dataset.i)}};
$("pp").onclick=()=>{if(manual){playing=!still.matches;start(scene);return}playing=!playing;btn()};
$("dash").addEventListener("click",e=>{
 const b=e.target.closest("button,input,summary");if(!b||!e.isTrusted)return;take();const d=b.dataset;
 if(d.go)show(d.go);
 else if(d.days){S.days=+d.days;show("overview",1);$("page").querySelector(`[data-days="${d.days}"]`).focus({preventScroll:true})}
 else if(d.tab){S.tab=+d.tab;const y=$("page").scrollTop;show("overview",1);$("page").scrollTop=y;$("page").querySelector(`[data-tab="${d.tab}"]`).focus({preventScroll:true})}
 else if(d.do){S.request=d.do;log(d.do==="approve"?"approval.create":"approval.reject","ok","docs__delete_page","","owner");show("approvals",1)}
 else if("edit" in d){S.pick=[...S.grant];S.dialog="edit";show("profiles",1);$("dlg").querySelector("input").focus({preventScroll:true})}
 else if(d.pick){S.pick[d.pick]=b.checked?1:0;show("profiles",1);$("dlg").querySelector(`[data-pick="${d.pick}"]`).focus({preventScroll:true})}
 else if("save" in d){S.grant=[...S.pick];S.dialog="";show("profiles",1);$("page").querySelector("[data-edit]").focus({preventScroll:true})}
 else if("trig" in d)app.classList.toggle($("dash").classList.contains("mob")?"open":"icons"),S.page==="overview"&&!$("dash").classList.contains("mob")&&show("overview",1);
 else if("close" in d){S.dialog="";show(S.page,1)}
 else if("stop" in d){S.dialog="";S.stopped=true;S.request="";log("emergency_stop.update","ok","enabled","","owner");show(S.page,1);$("stop").focus({preventScroll:true})}
 else if(b.id==="stop"){if(S.stopped){S.stopped=false;log("emergency_stop.update","ok","disabled","","owner")}else S.dialog="stop";show(S.page,1);$("dlg").querySelector("button")?.focus({preventScroll:true})}
});
$("dash").addEventListener("keydown",e=>{if(e.key==="Escape"&&S.dialog){take();S.dialog="";show(S.page,1)}});
new IntersectionObserver(([e])=>inView=e.isIntersecting,{threshold:.25}).observe($("dash"));
new ResizeObserver(fit).observe($("dash"));
if(!still.matches)$("dash").animate([{transform:"rotateX(18deg) translateY(60px) scale(.95)",opacity:0},{opacity:1,offset:.35},{transform:"none"}],{duration:1100,easing:"cubic-bezier(.2,.8,.2,1)"});
start(0);requestAnimationFrame(tick);

/* Closing picture: the same dashboard, tilted, sliding along its own plane as the page scrolls */
{const keep=S;S=fresh();$("tilt").innerHTML=`<div class="app"><div class="side">${full}</div><div class="main"><div class="bar"><span class="trig">${ic("panel-left")}</span><span>Overview</span><span class="mini">${ic("circle-stop")}Stop gateway</span></div><div class="page calm">${views.overview(1006)}</div></div></div>`;S=keep;$("tilt").querySelector("[data-go]").setAttribute("aria-current","page")}
if(!still.matches){const box=$("tilt").parentNode;let on=0;const slide=()=>{const r=box.getBoundingClientRect(),k=Math.max(-1,Math.min(1,(r.top+r.height/2-innerHeight/2)/innerHeight));$("tilt").style.translate=`${k*70}px ${k*130}px`};new IntersectionObserver(([e])=>{on=e.isIntersecting;slide()}).observe(box);addEventListener("scroll",()=>on&&requestAnimationFrame(slide),{passive:true})}

/* Flow diagram */
const calls={
 read:{t:"Read a file",a:1,s:0,tool:"get_file"},
 delete:{t:"Delete a page",a:0,s:1,tool:"delete_page"},
 deny:{t:"Use a tool it was not given",a:2,s:2,tool:"run_query"}
};
const checks=["Is the token valid?","Is the tool in its profile?","Does it need your approval?","Add the real credential"];
const agents=[...$("agents").children],srv=[...$("servers").children],gate=document.querySelector(".gate"),flow=$("flow");
let chosen="read",run=0,wires=[];const lit=new Set;
const light=()=>{[...$("wires").querySelectorAll(".lit")].forEach((p,i)=>p.classList.toggle("on",lit.has(i)));[...$("ports").children].forEach((g,i)=>g.classList.toggle("on",lit.has(i>>1)))};
const draw=()=>{
 const v=matchMedia("(max-width:700px)").matches,o=e=>({x:e.offsetLeft,y:e.offsetTop,w:e.offsetWidth,h:e.offsetHeight}),g=o(gate);
 const line=(n,i,out)=>{const b=o(n);let p,q;
  if(v){p=[b.x+b.w/2,out?b.y:b.y+b.h];q=[g.x+g.w*(.3+.2*i),out?g.y+g.h:g.y]}
  else{p=[out?b.x:b.x+b.w,b.y+b.h/2];q=[out?g.x+g.w:g.x,g.y+g.h*(.36+.14*i)]}
 const [A,C]=out?[q,p]:[p,q],m=v?(A[1]+C[1])/2:(A[0]+C[0])/2;
  return v?`M${A}C${A[0]} ${m} ${C[0]} ${m} ${C}`:`M${A}C${m} ${A[1]} ${m} ${C[1]} ${C}`};
 wires=[...agents.map((n,i)=>line(n,i,0)),...srv.map((n,i)=>line(n,i,1))];
 const ends=wires.map(d=>{const n=d.match(/-?[\d.]+/g).map(Number);return [n.slice(0,2),n.slice(-2)]}),was=i=>lit.has(i)?"on":"";
 $("wires").innerHTML=wires.map((d,i)=>`<path class="base" d="${d}"/><path class="lit ${was(i)}" pathLength="1" d="${d}"/>`).join("");
 $("ports").innerHTML=ends.map((e,i)=>`<g class="${was(i)}">${e.map(p=>`<circle cx="${p[0]}" cy="${p[1]}" r="7"/><circle cx="${p[0]}" cy="${p[1]}" r="3"/>`).join("")}</g>`).join("").replace(/(<circle[^>]*r="3"\/>)(<circle)/g,"$1</g><g>$2");
 light();
};
const wait=ms=>new Promise(r=>setTimeout(r,still.matches?0:ms));
const move=async(id,wire,label,icon,back)=>{
 lit.add(wire);light();
 if(still.matches)return;
 const c=document.createElement("span");c.className="chip";c.innerHTML=ic(icon)+label;c.style.offsetPath=`path("${wires[wire]}")`;flow.append(c);
 const a=c.animate([{offsetDistance:back?"100%":"0%",opacity:0},{opacity:1,offset:.12},{opacity:1,offset:.88},{offsetDistance:back?"0%":"100%",opacity:0}],{duration:1050,easing:"cubic-bezier(.45,0,.3,1)"});
 await a.finished.catch(()=>{});c.remove();
};
const mark=(i,c,t="")=>{const li=$("checks").children[i];li.className=c;li.lastChild.innerHTML=c==="ok"?t+ic("check"):c==="no"?t+ic("x"):t};
const clear=()=>{$("checks").innerHTML=checks.map(t=>`<li><span>${t}</span><i></i></li>`).join("");lit.clear();light();[...agents,...srv].forEach(n=>n.classList.remove("on"));flow.querySelectorAll(".chip").forEach(c=>c.remove());$("act").textContent="Every call lands in the audit log."};
const tell=t=>$("cap").textContent=t;
const play=async k=>{
 chosen=k;const id=++run,c=calls[k],who=agents[c.a].textContent,where=srv[c.s].firstChild.textContent,dead=()=>id!==run;
 $("pick").innerHTML=Object.entries(calls).map(([n,v])=>`<button type="button" data-k="${n}" aria-pressed="${n===k}">${v.t}</button>`).join("");
 clear();agents[c.a].classList.add("on");
 const check=async(i,t)=>{mark(i,"now");await wait(480);if(!dead())mark(i,"ok",t)};
 tell(`${who} calls ${c.tool}. It sends only its own gateway token.`);
 await move(id,c.a,c.tool,"square-terminal");if(dead())return;
 await check(0);if(dead())return;
 if(k==="deny"){mark(1,"now");await wait(480);if(dead())return;mark(1,"no","Not allowed");tell(`The ${where} tools are not in ${who}’s profile, so the call stops here. ${where} never hears about it.`);await move(id,c.a,"Denied","x",1);return}
 await check(1);if(dead())return;
 if(k==="delete"){
  mark(2,"now","Waiting for you");tell("This is a delete, so the gateway blocks it and asks you. Approve or reject it.");
  $("act").innerHTML=`<button type="button" data-y="1">Approve</button><button type="button" data-y="0">Reject</button>`;
  const yes=await new Promise(r=>$("act").onclick=e=>{const b=e.target.closest("button");if(b)r(b.dataset.y==="1")});if(dead())return;
  $("act").textContent="Every call lands in the audit log.";$("replay").focus({preventScroll:true});
  if(!yes){mark(2,"no","Rejected");tell("You rejected it, so nothing was deleted.");await move(id,c.a,"Rejected","x",1);return}
  mark(2,"ok","Approved once");tell(`${who} repeats the same call, and this time it passes. The approval is now used up.`);
  await move(id,c.a,c.tool,"square-terminal");if(dead())return;
 }else{await check(2,"Read only");if(dead())return}
 await check(3);if(dead())return;
 if(k==="read")tell(`The gateway adds the ${where} credential and passes the call on. ${who} never sees that credential.`);
 await move(id,3+c.s,"With credential","key-round");if(dead())return;
 srv[c.s].classList.add("on");await wait(250);if(dead())return;
 await move(id,3+c.s,"Result","check",1);if(dead())return;await move(id,c.a,"Result","check",1);if(dead())return;
 tell(k==="read"?`${who} has its file, and the call is in your audit log. ${who} never saw the ${where} credential.`:`The page is gone, because you said so. The next delete will wait for you again.`);
};
$("pick").onclick=e=>{const b=e.target.closest("button");if(b){const k=b.dataset.k;play(k);$("pick").querySelector(`[data-k=${k}]`).focus()}};
$("replay").onclick=()=>play(chosen);
draw();new ResizeObserver(draw).observe(flow);document.fonts?.ready.then(draw);
play("read");
// Start over when the diagram first comes into view, so nobody misses the first run
const seen=new IntersectionObserver(([e])=>{if(e.isIntersecting){seen.disconnect();play(chosen)}},{threshold:.35});seen.observe(flow);

/* Profile demo: tool names come from the built-in providers in src/providers.ts */
const prov=[["GitHub","github",["list_issues","get_file","create_issue"]],["Google","google",["calendar_events","drive_list_files"]],["Slack","slack",["list_channels","post_message"]]];
$("sws").innerHTML=prov.map((p,i)=>`<label class="sw"><span>${p[0]}</span><input type="checkbox" role="switch" id="sw${i}" ${i<2?"checked":""}></label>`).join("");
const tools=fresh=>{
 const list=prov.flatMap((p,i)=>$("sw"+i).checked?p[2].map(t=>[i,`${p[1]}__${t}`]):[]);let n=0;
 $("tcount").textContent=list.length?`The agent sees ${list.length} tools`:"The agent sees no tools";
 $("tools").innerHTML=list.map(([i,t])=>`<li style="${fresh===i||fresh==="all"?`animation-delay:${60*n++}ms`:"animation:none"}"><code>${t}</code></li>`).join("")||`<li class="muted">Turn on a server to share its tools.</li>`;
};
$("sws").onchange=e=>tools(+e.target.id.slice(2));tools();
const once=new IntersectionObserver(([e])=>{if(e.isIntersecting){once.disconnect();tools("all")}},{threshold:.4});once.observe($("tools"));

/* Write policy demo */
const pol=[["Ask me every time","Default","A write or delete waits on your Approvals page. One approval covers one exact call, once."],["Confirm deletes in chat","Optional","The question opens in the agent’s own dialog. Tested with Claude Code. The gateway trusts that program to really ask you."],["Run directly","For servers you trust","Writes and deletes run at once. There is no second chance, and the audit log marks each direct delete."]];
$("pol").innerHTML=pol.map((p,i)=>`<label><input type="radio" name="pol" value="${i}" ${i?"":"checked"}>${p[0]}<span>${p[1]}</span></label>`).join("");
$("pol").onchange=e=>$("res").textContent=pol[e.target.value][2];$("res").textContent=pol[0][2];

/* Changed tool demo */
let held=true;const diff=()=>{$("dtag").textContent=held?"Held back":"Approved";$("dbtn").textContent=held?"Approve the change":"Undo"};
$("dbtn").onclick=()=>{held=!held;diff()};diff();

/* Setup */
const first="read -rs WHEREMYMCP_TOKEN && export WHEREMYMCP_TOKEN\n";
const cmds={"Claude Code":first+"claude mcp add --transport http --scope user wheremymcp \\\n  http://127.0.0.1:8080/mcp \\\n  --header 'Authorization: Bearer ${WHEREMYMCP_TOKEN}'","Codex":first+"codex mcp add wheremymcp \\\n  --url http://127.0.0.1:8080/mcp \\\n  --bearer-token-env-var WHEREMYMCP_TOKEN"};
const tab=n=>{$("cmd").textContent=cmds[n];$("tabs").innerHTML=Object.keys(cmds).map(k=>`<button type="button" aria-pressed="${k===n}">${k}</button>`).join("")};
$("tabs").onclick=e=>{const b=e.target.closest("button");if(b){const n=b.textContent;tab(n);[...$("tabs").children].find(x=>x.textContent===n).focus()}};tab("Claude Code");
document.querySelectorAll(".code").forEach(box=>{const b=document.createElement("button");b.type="button";b.className="icon";const set=(i,t)=>{b.innerHTML=ic(i);b.setAttribute("aria-label",t)};set("copy","Copy commands");
 b.onclick=async()=>{const p=box.querySelector("pre");try{await navigator.clipboard.writeText(p.textContent);set("check","Copied")}catch{getSelection().selectAllChildren(p);set("check","Selected, press copy on your keyboard")}setTimeout(()=>set("copy","Copy commands"),1800)};box.append(b)});
}
