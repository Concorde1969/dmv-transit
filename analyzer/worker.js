// One worker holds one copy of the model and looks after a share of the destination zones.
importScripts("model.js", "engine.js");
let M,mine=[],job=0,ok;const ready=new Promise(r=>ok=r); // resolves once the model is warm; estimates wait for it
const tick=()=>new Promise(r=>setTimeout(r,0));
onmessage=async e=>{const q=e.data;
  if(q.init){try{const b=Uint8Array.from(atob(ENGINE),c=>c.charCodeAt(0));M=new Model(await WebAssembly.compile(b),q.N,q.D);mine=q.mine;
    let n=0;for(const d of mine){M.baseline(d);if(++n%8===0){postMessage({warm:n});await tick()}}postMessage({warm:mine.length,done:1});ok()}catch(x){postMessage({err:String(x&&x.message||x)})}return}
  if(q.stop!==undefined){job=q.stop;return}
  job=q.job;const id=q.job;await ready;if(id!==job)return; M.route(q.route);
  let A=null,n=0;const add=c=>{if(!A)A={raw:new Float64Array(M.nc+1),o:new Float64Array(M.nz),n:new Float64Array(M.nz),min:0,from:[0,0,0,0]};c.raw.forEach((v,i)=>A.raw[i]+=v);c.o.forEach((v,i)=>A.o[i]+=v);c.n.forEach((v,i)=>A.n[i]+=v);A.min+=c.min;c.from.forEach((v,i)=>A.from[i]+=v)};
  for(const d of mine){const c=M.change(d);if(c)add(c);if(++n%12===0){postMessage({job:id,n,A});A=null;await tick();if(id!==job)return}}
  postMessage({job:id,n,A,done:1})}
