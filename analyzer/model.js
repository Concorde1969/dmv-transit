// The demand model, running in the browser: network + all-mode trips + atoms -> weekday transit trips,
// and the change when a route is added. Used inside Web Workers (and by the Node test).
const PSHARE=.5, SPEED={local:19,limited:24,brt:30,express:45,rail:50}, CIRC=1.25, KZ=12, WPEN={local:7,limited:7,brt:7,express:11,rail:5}, IVT={local:1,limited:1,brt:1,express:.85,rail:.9};
const effWait=h=>h/2<=10?h/2:10+(h/2-10)*.15;
async function unpack(rows){ // rows of {k,t,n,d} (gzip+base64 typed arrays) or {k,v}
  const o={}; for(const r of rows){ if(!r.d){o[r.k]=r.v;continue}
    const s=atob(r.d),b=new Uint8Array(s.length); for(let i=0;i<s.length;i++)b[i]=s.charCodeAt(i);
    const buf=await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    o[r.k]=new({i4:Int32Array,f4:Float32Array,f8:Float64Array,u1:Uint8Array}[r.t])(buf) } return o }
class Model{
  constructor(mod,N,D){
    this.N=N;this.D=D; const I=new WebAssembly.Instance(mod,{wasi_snapshot_preview1:{random_get:()=>0}}),x=this.x=I.exports; x._initialize();
    this.nz=D.lat.length; this.nc=D.cp.length-1; this.nr=N.bp.length; this.nst=N.nst; this.nn=N.isg.length; this.m=N.pn.length; this.np=N.ps.length-1; const X=200,mm=this.m+X;
    const al={}; this.al=al; const A=(k,T,n,src)=>{al[k]={p:x.mem(n*T.BYTES_PER_ELEMENT),T,n,src}};
    A('ps',Int32Array,this.np+3,N.ps);A('pn',Int32Array,mm,N.pn);A('prt',Int32Array,this.np+2,N.prt);A('pt',Float32Array,mm,N.pt);A('ppu',Uint8Array,mm,N.ppu);A('pdo',Uint8Array,mm,N.pdo);
    A('f0',Float32Array,this.np+2,N.f0);A('f1',Float32Array,this.np+2,N.f1);A('bp',Float64Array,this.nc+1,N.bp);A('iv',Float64Array,this.nc+1,N.iv);A('ip',Int32Array,this.nn+1);A('ie',Int32Array,mm);A('ipat',Int32Array,mm);
    const w=this.csr(N.lj,N.li,N.lc,N.lk); A('wp',Int32Array,this.nn+1,w[0]);A('wi',Int32Array,w[1].length,w[1]);A('wc',Float32Array,w[2].length,w[2]);A('wk',Int32Array,w[3].length,w[3]);A('isg',Uint8Array,this.nn,N.isg);
    A('gp',Int32Array,N.gp.length,N.gp);A('gs',Int32Array,N.gs.length,N.gs);A('gc',Float32Array,N.gc.length,N.gc);A('gz',Int32Array,N.gz.length,N.gz);A('gw',Float32Array,N.gw.length,N.gw);
    A('es',Int32Array,N.es.length,N.es);A('ec',Float32Array,N.ec.length,N.ec);A('ep',Int32Array,N.ep.length,N.ep);A('ul',Uint8Array,8*this.nst);
    x.setup(this.nn,this.np,this.m,this.nc,N.gz.length,this.nz,...['ps','pn','prt','pt','ppu','pdo','f0','f1','bp','iv','ip','ie','ipat','wp','wi','wc','wk','isg'].map(k=>al[k].p)); x.setgrp(...['gp','gs','gc','gz','gw'].map(k=>al[k].p)); x.work(mm);
    for(const k in al){const a=al[k]; if(a.src)this.v(k).set(a.src)} this.route(null);
    this.A=Float64Array.from(D.act,a=>Math.log1p(a/8000)); this.base=new Map(); const c=Math.cos(38.95*Math.PI/180)*111.32; this.zx=Float64Array.from(D.lon,v=>v*c); this.zy=Float64Array.from(D.lat,v=>v*110.574); this.sx=Float64Array.from(N.nlon,v=>v*c); this.sy=Float64Array.from(N.nlat,v=>v*110.574);
    this.fv=Float64Array.from({length:256},(_,q)=>q?.02*2**(q/8):0) }
  v(k){const a=this.al[k];return new a.T(this.x.memory.buffer,a.p,a.n)}
  csr(j,i,c,k){const n=this.nn,p=new Int32Array(n+1);for(const q of j)p[q+1]++;for(let q=0;q<n;q++)p[q+1]+=p[q];const h=p.slice(),I=new Int32Array(i.length),C=new Float32Array(i.length),K=new Int32Array(i.length);for(let e=0;e<i.length;e++){const q=h[j[e]]++;I[q]=i[e];C[q]=c[e];K[q]=k[e]}return[p,I,C,K]}
  route(r){ // add (or remove) the new route in both directions, then re-index
    const m0=this.m,ps=this.v('ps'),pn=this.v('pn'),pt=this.v('pt'),prt=this.v('prt'),pu=this.v('ppu'),pd=this.v('pdo'),f=[this.v('f0'),this.v('f1')]; let m=m0,np=this.np;
    if(r){const k=r.nodes.length;for(const back of[0,1]){for(let i=0;i<k;i++){const q=back?k-1-i:i;pn[m]=r.nodes[q];pt[m]=back?r.t[k-1]-r.t[q]:r.t[q];pu[m]=pd[m]=1;m++}prt[np]=this.nc;for(const t of[0,1])f[t][np]=r.h[t]?.5/effWait(r.h[t]):0;np++;ps[np]=m}
      this.v('bp')[this.nc]=WPEN[r.kind];this.v('iv')[this.nc]=IVT[r.kind]}
    const ip=this.v('ip'),ie=this.v('ie'),iq=this.v('ipat');ip.fill(0);for(let b=0;b<m;b++)ip[pn[b]+1]++;for(let q=0;q<this.nn;q++)ip[q+1]+=ip[q];const h=ip.slice();for(let p=0;p<np;p++)for(let b=ps[p];b<ps[p+1];b++){const q=h[pn[b]]++;ie[q]=b;iq[q]=p}
    this.x.setup(this.nn,np,m,this.nc,this.N.gz.length,this.nz,...['ps','pn','prt','pt','ppu','pdo','f0','f1','bp','iv','ip','ie','ipat','wp','wi','wc','wk','isg'].map(k=>this.al[k].p)); this.x.index(); this.r=r }
  solve(t,d,lab){const a=this.D.dests[d],z0=this.N.zq[a],np=this.N.zq[a+1]-z0; this.x.zone(t,np,this.al.ep.p+4*z0,this.al.es.p,this.al.ec.p,lab?this.al.ul.p:0,this.nst);
    const B=this.x.memory.buffer; return{a,np,c:new Float32Array(B,this.x.pcost(),this.nz),ui:new Int16Array(B,this.x.pui(),this.nz*KZ),uq:new Uint8Array(B,this.x.puq(),this.nz*KZ)}}
  car(i,a){const d=Math.hypot(this.zx[i]-this.zx[a],this.zy[i]-this.zy[a]),v=Math.min(22+d,58),P=this.D.par;this.d=d;return 5+d*1.32/v*60+P.park*this.A[a]+P.own*this.A[i]}
  F(d,i){return this.fv[this.D.F[d*this.nz+i]]}
  baseline(d){ // calibrated trips to destination d, both periods
    const{cp,ct,cw,lam,par}=this.D,out=[]; for(const t of[0,1]){const s=this.solve(t,d,1),T=new Float32Array(this.nz),R=new Float32Array(this.nc);
      for(let i=0;i<this.nz;i++){const f=this.F(d,i),c=s.c[i];if(i===s.a||!f||!(c<230))continue;const car=this.car(i,s.a);if(this.d<.8)continue;
        const cap=f*PSHARE*Math.min(1,(this.d-.8)/1.5),z=par.b0-par.th*(c-car);if(cap/(1+Math.exp(-z))<=.002)continue;let e=0;
        for(let y=i*KZ;y<i*KZ+KZ&&s.ui[y]>=0;y++)for(let g=cp[s.ui[y]];g<cp[s.ui[y]+1];g++)e+=lam[ct[g]]*cw[g]*s.uq[y]*.01;
        const v=T[i]=cap/(1+Math.exp(-z-Math.max(-7,Math.min(7,e))));   // the atoms act on the odds, so transit never exceeds all trips
        for(let y=i*KZ;y<i*KZ+KZ&&s.ui[y]>=0;y++)R[s.ui[y]]+=v*s.uq[y]*.01}
      out.push({c:s.c.slice(),T,R,u:this.v('ul').slice(0,s.np*this.nst),np:s.np})} this.base.set(d,out); return out}
  touched(b,t){const r=this.r;if(!r.h[t])return false;const n=r.nodes,bp=WPEN[r.kind],iv=IVT[r.kind];for(let q=0;q<b.np;q++){const o=q*this.nst;for(let l=0;l<n.length;l++){const ul=b.u[o+n[l]];if(ul>=180)continue;for(let k=0;k<n.length;k++)if(k!==l&&Math.abs(r.t[k]-r.t[l])*iv+bp+ul+1<b.u[o+n[k]])return true}}return false}
  // Trips between two places grow when travel gets easier: x = ((1 + odds after)/(1 + odds before))^gen, with gen set so
  // that taking all transit away would lose 21% of its trips, as riders say. from: new transit trips by where they
  // come from [not made before, car, walk or bike, other].
  change(d){ // effect of the new route on trips to destination d; null when nothing changes
    const B=this.base.get(d)||this.baseline(d),{par,mo,ma,wl,oth}=this.D; let out=null;
    for(const t of[0,1]){const b=B[t];if(!this.touched(b,t))continue;const s=this.solve(t,d,0),a=s.a;out=out||{d,raw:new Float32Array(this.nc+1),o:new Float32Array(this.nz),n:new Float32Array(this.nz),min:0,from:new Float64Array(4)};
      for(let g=0;g<this.nc;g++)out.raw[g]-=b.R[g];
      for(let i=0;i<this.nz;i++){const c1=s.c[i],c0=b.c[i],T=b.T[i];let v=T,made=0;const f0=this.F(d,i);
        if(i!==a&&f0&&c1<230&&!(c0<230&&Math.abs(c1-c0)<.05)){const car=this.car(i,a);if(this.d>=.8){const f=f0*PSHARE*Math.min(1,(this.d-.8)/1.5);
          if(T>.002&&c0<230){const p=Math.min(T/f,.9),od=p/(1-p)*Math.exp(-par.th*(c1-c0)),e=f*Math.max(1,T/f/.9),x=((1+od)*(1-p))**par.gen;v=e*x*od/(1+od);made=e*(x-1)}
          else{const k=par.b0+.5*(mo[i]+ma[a]),o1=Math.exp(k-par.th*(c1-car));let old=0,o0=0;if(c0<230){o0=Math.exp(k-par.th*(c0-car));old=f*o0/(1+o0)}const x=((1+o1)/(1+o0))**par.gen;v=Math.max(0,T+f*x*o1/(1+o1)-old);made=f*(x-1)}
          const m=v-T-made,w=m*Math.exp(-this.d/wl[i]),o=(m-w)*oth[i];out.from[0]+=made;out.from[1]+=m-w-o;out.from[2]+=w;out.from[3]+=o}
          if(c0<230)out.min+=T*(c0-c1)}
        out.o[i]+=v-T; if(v>0)for(let y=i*KZ;y<i*KZ+KZ&&s.ui[y]>=0;y++){const w=v*s.uq[y]*.01;out.raw[s.ui[y]]+=w;if(s.ui[y]===this.nc)out.n[i]+=w}}}
    return out}
}
if(typeof module!=='undefined')module.exports={Model,unpack,effWait,SPEED,CIRC,WPEN,IVT};
