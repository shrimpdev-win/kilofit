export const Scenes=(()=>{
let S=1,R=Math.random;
const rng=s=>()=>{s|=0;s=s+0x6D2B79F5|0;let t=Math.imul(s^s>>>15,1|s);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296};
const rnd=(a,b)=>a+(b-a)*R();
const st=(G,a)=>{a.forEach((c,i)=>Array.isArray(c)?G.addColorStop(c[0],c[1]):G.addColorStop(i/(a.length-1),c));return G};
const lin=(g,x0,y0,x1,y1,...a)=>st(g.createLinearGradient(x0,y0,x1,y1),a);
const rad=(g,x,y,r,...a)=>st(g.createRadialGradient(x,y,0,x,y,r),a);
const rect=(g,x,y,w,h,f)=>{g.fillStyle=f;g.fillRect(x,y,w,h)};
const ell=(g,x,y,rx,ry,f,rot=0)=>{g.beginPath();g.ellipse(x,y,rx,ry,rot,0,7);if(f){g.fillStyle=f;g.fill()}};
const rr=(g,x,y,w,h,r,f)=>{g.beginPath();g.roundRect(x,y,w,h,r);if(f){g.fillStyle=f;g.fill()}};
const poly=(g,p,f)=>{g.beginPath();p.forEach((q,i)=>i?g.lineTo(q[0],q[1]):g.moveTo(q[0],q[1]));g.closePath();g.fillStyle=f;g.fill()};
const soft=(g,b,fn)=>{g.save();g.filter=`blur(${Math.max(.2,b*S)}px)`;fn();g.restore()};
const layer=(g,b,fn)=>{const c=document.createElement('canvas');c.width=g.canvas.width;c.height=g.canvas.height;const q=c.getContext('2d');q.setTransform(g.getTransform());fn(q);g.save();g.setTransform(1,0,0,1,0,0);g.filter=`blur(${Math.max(.2,b*S)}px)`;g.drawImage(c,0,0);g.restore()};
const txt=(g,t,x,y,size,f,w=600,al='left')=>{g.font=`${w} ${size}px 'Segoe UI','Malgun Gothic',sans-serif`;g.textAlign=al;g.textBaseline='alphabetic';g.fillStyle=f;g.fillText(t,x,y)};

function wood(g,V,a,b,n=5){
  const ph=V/n;
  for(let i=0;i<n;i++){
    rect(g,0,i*ph,1000,ph+1,lin(g,0,i*ph,1000,i*ph+ph,a,b,a));
    rect(g,0,i*ph,1000,ph,`rgba(40,18,4,${rnd(0,.16)})`);
    for(let k=0;k<34;k++){
      const y=i*ph+rnd(2,ph-2);
      g.strokeStyle=R()<.5?`rgba(50,24,8,${rnd(.04,.2)})`:`rgba(255,226,186,${rnd(.03,.12)})`;
      g.lineWidth=rnd(.5,2.2);g.beginPath();g.moveTo(0,y);
      g.bezierCurveTo(300,y+rnd(-9,9),700,y+rnd(-9,9),1000,y+rnd(-5,5));g.stroke();
    }
    rect(g,0,i*ph,1000,1.8,'rgba(30,12,2,.5)');rect(g,0,i*ph+1.8,1000,1,'rgba(255,230,200,.16)');
  }
}
function leaf(g,x,y,len,w,rot,c1,c2){
  g.save();g.translate(x,y);g.rotate(rot);
  g.beginPath();g.moveTo(0,0);g.bezierCurveTo(len*.25,-w,len*.75,-w*.9,len,0);g.bezierCurveTo(len*.75,w*.9,len*.25,w,0,0);
  g.fillStyle=lin(g,0,-w,0,w,c1,c2);g.fill();
  g.strokeStyle='rgba(255,255,255,.28)';g.lineWidth=1.4;g.beginPath();g.moveTo(0,0);g.lineTo(len*.96,0);g.stroke();
  g.lineWidth=.6;for(let i=1;i<8;i++){const p=i/8*len;g.beginPath();g.moveTo(p,0);g.lineTo(p+len*.09,-w*.55);g.moveTo(p,0);g.lineTo(p+len*.09,w*.55);g.stroke()}
  g.restore();
}
function bokeh(g,n,V,cols,r0,r1,y0=0,y1=1){for(let i=0;i<n;i++){const x=rnd(0,1000),y=rnd(y0,y1)*V,r=rnd(r0,r1);g.globalAlpha=rnd(.12,.5);ell(g,x,y,r,r,cols[R()*cols.length|0])}g.globalAlpha=1}
function cloud(g,x,y,w,a){soft(g,w*.07,()=>{for(let i=0;i<9;i++)ell(g,x+rnd(-w,w),y+rnd(-w*.1,w*.08),w*rnd(.2,.45),w*rnd(.06,.14),`rgba(255,255,255,${a})`)})}
function hills(g,V,base,amp,col,o){const p=[[0,V]];for(let x=0;x<=1000;x+=5)p.push([x,base+Math.sin(x/170+o)*amp+Math.sin(x/61+o*2)*amp*.36+Math.sin(x/19+o*3)*amp*.1+rnd(-1.5,1.5)]);p.push([1000,V]);poly(g,p,col)}
function saucer(g,x,y,r){
  soft(g,20,()=>ell(g,x+20,y+26,r*1.03,r*1.02,'rgba(20,8,0,.6)'));
  ell(g,x,y,r,r,rad(g,x-r*.3,y-r*.4,r*1.6,'#fff','#EDE8E1','#B9AFA4'));
  ell(g,x,y,r*.72,r*.72,rad(g,x,y,r*.74,[0,'#CFC6BC'],[.8,'#E9E3DB'],[1,'#F7F4F0']));
}
function latteCup(g,x,y,r){
  soft(g,12,()=>ell(g,x+14,y+18,r*1.04,r*1.04,'rgba(30,14,4,.55)'));
  g.save();g.translate(x,y);g.rotate(.5);g.lineWidth=r*.17;g.strokeStyle=lin(g,r,-r*.2,r*1.4,r*.3,'#fff','#CFC7BE');g.beginPath();g.ellipse(r*1.12,0,r*.28,r*.22,0,0,7);g.stroke();g.restore();
  ell(g,x,y,r,r,lin(g,x-r,y-r,x+r,y+r,'#fff','#E6DFD7','#C9BEB2'));
  ell(g,x,y,r*.9,r*.9,'#7d4f2c');ell(g,x,y,r*.885,r*.885,rad(g,x-r*.1,y-r*.15,r*.95,'#C98F58','#A9683A','#6F3E1C'));
  for(let i=0;i<220;i++){const a=rnd(0,6.28),d=r*rnd(.72,.87);ell(g,x+Math.cos(a)*d,y+Math.sin(a)*d,rnd(.6,2.4),rnd(.6,2),`rgba(240,205,160,${rnd(.15,.5)})`)}
  g.save();g.translate(x,y+r*.06);
  for(let i=6;i>0;i--){const k=i/6*r*.64;g.beginPath();g.moveTo(0,k*.98);g.bezierCurveTo(-k*1.25,k*.15,-k*.75,-k*.95,0,-k*.35);g.bezierCurveTo(k*.75,-k*.95,k*1.25,k*.15,0,k*.98);g.fillStyle=i%2?'#B5743F':'#FBF0DD';g.fill()}
  g.strokeStyle='#FBF0DD';g.lineWidth=r*.035;g.beginPath();g.moveTo(0,-r*.45);g.lineTo(0,r*.66);g.stroke();g.restore();
  g.globalAlpha=.5;soft(g,7,()=>ell(g,x-r*.42,y-r*.5,r*.3,r*.1,'#fff',-.7));g.globalAlpha=1;
}
function bottle(g,x,y,h){
  const w=h*.36,t=y-h;
  rr(g,x-w/2,t+h*.36,w,h*.64,w*.16,lin(g,x-w/2,0,x+w/2,0,[0,'#6B2F0A'],[.1,'#C4752A'],[.24,'#8A430F'],[.55,'#A55A1B'],[.82,'#6E300A'],[.94,'#D08A3E'],[1,'#5A2506']));
  rr(g,x-w*.2,t+h*.29,w*.4,h*.1,4,lin(g,x-w*.2,0,x+w*.2,0,'#5A2506','#B2691F','#5A2506'));
  rr(g,x-w*.25,t+h*.17,w*.5,h*.14,5,lin(g,x-w*.25,0,x+w*.25,0,[0,'#0c0c0d'],[.22,'#6a6a6e'],[.34,'#242426'],[.8,'#111'],[1,'#3b3b3e']));
  for(let i=0;i<22;i++)rect(g,x-w*.25+i*w*.5/22,t+h*.18,.9,h*.12,'rgba(255,255,255,.09)');
  rr(g,x-w*.15,t,w*.3,h*.19,w*.13,lin(g,x-w*.15,0,x+w*.15,0,'#0d0d0e','#59595d','#151516'));
  rr(g,x-w*.42,t+h*.5,w*.84,h*.36,3,lin(g,x-w*.42,0,x+w*.42,0,'#E9E1D5','#FFFDF8','#EFE8DD'));
  txt(g,'MOISTURE',x,t+h*.585,h*.042,'#3a2a1d',700,'center');txt(g,'SERUM',x,t+h*.64,h*.052,'#3a2a1d',300,'center');
  rect(g,x-w*.16,t+h*.665,w*.32,1,'#9c8872');
  txt(g,'히알루론산 2.0% + 판테놀',x,t+h*.705,h*.02,'#6b5743',400,'center');txt(g,'Net 30 ml / 1.01 fl. oz',x,t+h*.82,h*.018,'#6b5743',400,'center');
  g.globalAlpha=.55;soft(g,2,()=>rr(g,x-w*.45,t+h*.42,w*.06,h*.5,6,'#ffe9cc'));g.globalAlpha=1;
}
function mugShape(g,x,y,w,c1,c2,c3){
  const h=w*.96,top=y-h;
  g.lineWidth=w*.1;g.strokeStyle=lin(g,x+w*.4,0,x+w*.8,0,c2,c3);g.beginPath();g.ellipse(x+w*.52,top+h*.48,w*.24,h*.26,0,-1.9,1.9);g.stroke();
  g.beginPath();g.moveTo(x-w*.5,top);g.lineTo(x-w*.46,y-h*.08);g.quadraticCurveTo(x-w*.45,y+h*.03,x,y+h*.05);g.quadraticCurveTo(x+w*.45,y+h*.03,x+w*.46,y-h*.08);g.lineTo(x+w*.5,top);g.closePath();
  g.fillStyle=lin(g,x-w*.5,0,x+w*.5,0,[0,c2],[.2,c1],[.5,c2],[1,c3]);g.fill();
  g.save();g.clip();
  for(let i=0;i<420;i++)ell(g,rnd(x-w/2,x+w/2),rnd(top,y+h*.05),rnd(.5,2.1),rnd(.5,1.8),R()<.6?`rgba(60,48,38,${rnd(.1,.45)})`:'rgba(255,255,255,.3)');
  rect(g,x-w*.5,y-h*.26,w,h*.4,'rgba(112,84,62,.28)');g.restore();
  ell(g,x,top,w*.5,w*.12,lin(g,x-w*.5,0,x+w*.5,0,c1,c2));ell(g,x,top+w*.012,w*.455,w*.098,c3);
  ell(g,x,top+w*.03,w*.43,w*.08,rad(g,x-w*.1,top,w*.5,'#7A4A26','#3C1F0C'));
  g.globalAlpha=.6;soft(g,w*.018,()=>rr(g,x-w*.4,top+h*.18,w*.05,h*.55,9,'#fff'));g.globalAlpha=1;
}
function steam(g,x,y,h){g.globalAlpha=.26;soft(g,15,()=>{g.strokeStyle='#fff';g.lineWidth=19;[-38,10,52].forEach((d,i)=>{g.beginPath();g.moveTo(x+d,y);g.bezierCurveTo(x+d-50,y-h*.35,x+d+60,y-h*.6,x+d-10+i*12,y-h);g.stroke()})});g.globalAlpha=1}

const P={
latte(g,V){
  wood(g,V,'#8B5A34','#A87347');
  g.save();g.translate(735,50);g.rotate(.06);soft(g,14,()=>rect(g,-32,-120,340,300,'rgba(0,0,0,.6)'));rect(g,-40,-130,340,300,'#F5F0E6');for(let i=0;i<9;i++)rect(g,-10,-40+i*22,rnd(170,270),2,'#8e8a82');g.restore();
  saucer(g,450,V*.56,290);latteCup(g,450,V*.56,196);
  g.save();g.translate(790,V*.62);g.rotate(1.15);soft(g,7,()=>rr(g,-130,12,300,14,7,'rgba(20,8,0,.6)'));rr(g,-130,-5,230,11,5,lin(g,0,-5,0,6,'#fff','#9c9da0','#e3e4e6'));ell(g,130,0,48,26,rad(g,118,-8,60,'#fff','#A7A9AC','#6d6f72'));g.restore();
  for(let i=0;i<9;i++){const x=rnd(50,190),y=V*rnd(.78,.95);soft(g,4,()=>ell(g,x+4,y+6,18,12,'rgba(0,0,0,.5)'));ell(g,x,y,18,12,rad(g,x-5,y-4,20,'#8a5530','#3d1f0b'));g.strokeStyle='#2a1406';g.lineWidth=2;g.beginPath();g.moveTo(x-13,y);g.quadraticCurveTo(x,y+4,x+13,y);g.stroke()}
  rect(g,0,0,1000,V,rad(g,300,V*.2,1100,'rgba(255,236,200,.28)','rgba(255,236,200,0)','rgba(20,8,0,.4)'));
},
plant(g,V){
  rect(g,0,0,1000,V,lin(g,0,0,1000,V,'#F2EBDF','#DDD0BD','#B9A78F'));
  soft(g,18,()=>[120,430].forEach(x=>poly(g,[[x,V*.02],[x+250,V*.08],[x+390,V*.7],[x+140,V*.62]],'rgba(255,248,226,.8)')));
  soft(g,9,()=>{for(let i=0;i<11;i++)leaf(g,720,V*.34,rnd(90,220),rnd(18,36),rnd(1.6,4.6),'rgba(130,116,90,.34)','rgba(130,116,90,.34)')});
  g.save();g.translate(0,V*.8);wood(g,V*.2,'#A67A50','#C49A6C',3);g.restore();
  soft(g,20,()=>ell(g,580,V*.885,230,32,'rgba(40,24,8,.6)'));
  const vx=500,vy=V*.88;
  for(let i=0;i<16;i++){const a=-1.57+rnd(-1.25,1.25),l=rnd(200,370),x=vx+rnd(-18,18),y=vy-300,ex=x+Math.cos(a)*l*.6,ey=y+Math.sin(a)*l*.6;g.strokeStyle='#5c7a45';g.lineWidth=5;g.beginPath();g.moveTo(x,y+30);g.quadraticCurveTo(x,y-60,ex,ey);g.stroke();leaf(g,ex,ey,l*.8,rnd(34,62),a+rnd(-.35,.35),['#7FA65A','#5E8C4B','#8DB36B','#44743F'][i%4],['#3F6B36','#2F5A33','#4C7A40','#24512E'][i%4])}
  g.beginPath();g.moveTo(vx-48,vy-315);g.bezierCurveTo(vx-40,vy-240,vx-150,vy-190,vx-128,vy-60);g.quadraticCurveTo(vx-110,vy+2,vx,vy+6);g.quadraticCurveTo(vx+110,vy+2,vx+128,vy-60);g.bezierCurveTo(vx+150,vy-190,vx+40,vy-240,vx+48,vy-315);g.closePath();g.fillStyle=lin(g,vx-140,0,vx+140,0,'#fff','#EDE6DB','#B7A893');g.fill();
  ell(g,vx,vy-315,48,11,'#6f6250');for(let i=0;i<160;i++)ell(g,vx+rnd(-105,105),vy-rnd(20,170),rnd(.5,1.8),rnd(.5,1.8),'rgba(110,90,66,.4)');
},
coast(g,V){
  rect(g,0,0,1000,V*.46,lin(g,0,0,0,V*.46,'#2F7FC4','#7DBBE6','#DDF0F7'));for(let i=0;i<6;i++)cloud(g,rnd(0,1000),V*rnd(.06,.33),rnd(90,190),.5);
  rect(g,0,V*.44,1000,V*.56,lin(g,0,V*.44,0,V,'#1E6FA3','#1F93B0','#57C4BF','#A5E2D2'));
  for(let i=0;i<1500;i++){const k=Math.pow(R(),1.6),y=V*(.445+k*.44);rect(g,rnd(-20,1000),y,rnd(3,9)+k*34,.6+k*1.8,R()<.5?`rgba(255,255,255,${rnd(.04,.3)})`:`rgba(6,52,92,${rnd(.05,.2)})`)}
  hills(g,V*.455,V*.43,V*.008,'#7396AE',2);
  const cl=[[640,V*.47],[690,V*.36],[740,V*.345],[800,V*.27],[870,V*.255],[940,V*.2],[1000,V*.19],[1000,V*.72],[900,V*.63],[800,V*.565],[700,V*.51]];
  poly(g,cl,lin(g,640,V*.2,1000,V*.7,'#7C8F55','#5B6240','#4B4038'));
  g.save();g.beginPath();cl.forEach((q,i)=>i?g.lineTo(q[0],q[1]):g.moveTo(q[0],q[1]));g.clip();
  for(let i=0;i<900;i++){const x=rnd(640,1000),y=V*rnd(.18,.72);poly(g,[[x,y],[x+rnd(3,14),y+rnd(6,22)],[x-rnd(1,8),y+rnd(6,22)]],y<V*.4?`rgba(${130+rnd(0,60)},${160+rnd(0,40)},88,${rnd(.15,.5)})`:`rgba(${30+rnd(0,90)},${26+rnd(0,70)},${22+rnd(0,50)},${rnd(.15,.45)})`)}
  g.restore();
  g.beginPath();g.moveTo(0,V*.84);for(let x=0;x<=1000;x+=20)g.lineTo(x,V*.84+Math.sin(x/160-.8)*V*.028);g.lineTo(1000,V);g.lineTo(0,V);g.fillStyle=lin(g,0,V*.8,0,V,'#EED9AE','#D8BB86');g.fill();
  for(let i=0;i<1300;i++)rect(g,rnd(0,1000),V*rnd(.9,1),1.4,1.2,R()<.5?'rgba(110,80,40,.35)':'rgba(255,248,226,.5)');
  g.lineCap='round';for(let k=0;k<4;k++){g.strokeStyle=`rgba(255,255,255,${.95-k*.22})`;g.lineWidth=10-k*2;g.beginPath();g.moveTo(0,V*(.82-k*.018));for(let x=0;x<=1000;x+=20)g.lineTo(x,V*(.84-k*.018)+Math.sin(x/160+k*.5-.8)*V*.028+rnd(-2.4,2.4));g.stroke()}
},
sunset(g,V){
  const hz=V*.6;rect(g,0,0,1000,hz,lin(g,0,0,0,hz,'#2B2A5E','#6E3F7C','#D4626A','#F79A52','#FFD884'));
  rect(g,0,0,1000,hz,rad(g,560,hz-40,520,'rgba(255,244,190,.95)','rgba(255,190,90,.35)','rgba(255,140,60,0)'));ell(g,560,hz-46,44,44,'#FFF7D6');
  soft(g,7,()=>{for(let i=0;i<32;i++){const y=hz*rnd(.1,.85);ell(g,rnd(0,1000),y,rnd(60,260),rnd(3,11),y>hz*.5?`rgba(255,${150+rnd(0,70)},110,.42)`:'rgba(240,130,150,.28)')}});
  rect(g,0,hz,1000,V-hz,lin(g,0,hz,0,V,'#F2A05C','#A9546A','#3B2B5B','#1D1A3B'));
  for(let i=0;i<1800;i++){const k=Math.pow(R(),1.5),y=hz+k*(V-hz),dx=560+(R()-.5)*(60+k*330)*(R()<.7?1:3.4);rect(g,dx,y,rnd(4,14)+k*44,.6+k*2.4,Math.abs(dx-560)<70+k*130?`rgba(255,236,170,${rnd(.2,.85)})`:`rgba(255,160,120,${rnd(.04,.2)})`)}
  hills(g,hz+3,hz-12,14,'#4B2E55',1);poly(g,[[0,V],[0,V*.7],[70,V*.66],[170,V*.665],[250,V*.72],[330,V*.84],[390,V]],'#150F22');
  poly(g,[[104,V*.67],[114,V*.4],[144,V*.4],[154,V*.67]],lin(g,104,0,154,0,'#1b1428','#3d2844','#6b3c4c'));rect(g,108,V*.375,42,V*.03,'#2a1c33');rect(g,117,V*.378,24,V*.022,'#FFE9A0');poly(g,[[106,V*.376],[129,V*.335],[152,V*.376]],'#1b1428');
  g.strokeStyle='rgba(25,16,36,.9)';g.lineWidth=2.4;[[700,.2],[742,.235],[668,.255],[790,.19]].forEach(([x,y])=>{g.beginPath();g.moveTo(x-16,V*y-6);g.quadraticCurveTo(x-6,V*y-11,x,V*y);g.quadraticCurveTo(x+6,V*y-11,x+16,V*y-6);g.stroke()});
},
serum(g,V){
  rect(g,0,0,1000,V,lin(g,0,0,1000,V,'#F6E4D4','#EFCDB6','#DDA98C'));
  soft(g,26,()=>poly(g,[[0,0],[300,0],[760,V],[360,V]],'rgba(255,250,240,.5)'));
  soft(g,14,()=>{for(let i=0;i<8;i++)leaf(g,900,90,rnd(180,360),rnd(20,38),rnd(1.7,3.2),'rgba(150,90,60,.3)','rgba(150,90,60,.3)')});
  soft(g,24,()=>ell(g,570,V*.9,360,54,'rgba(110,56,28,.5)'));
  const pd=()=>lin(g,180,0,820,0,'#FFF3E6','#F4D9C4','#C99676');rr(g,180,V*.8,640,V*.11,0,pd());ell(g,500,V*.91,320,40,pd());ell(g,500,V*.8,320,44,lin(g,180,0,820,0,'#FFF9F1','#F8E4D3'));
  soft(g,10,()=>ell(g,570,V*.806,150,17,'rgba(90,40,14,.6)'));bottle(g,500,V*.805,V*.66);
  [[250,.79],[300,.815],[735,.8]].forEach(([x,y])=>{soft(g,5,()=>ell(g,x+8,V*y+9,26,9,'rgba(90,40,14,.45)'));ell(g,x,V*y,24,18,rad(g,x-8,V*y-8,30,'#FFFDF5','#E9C9A8','#B8825A'))});
},
serumAlpha(g,V){bottle(g,500,V*.95,V*.9)},
mug(g,V){rect(g,0,0,1000,V,lin(g,0,0,0,V,'#EEEDEA','#DAD8D3','#F2F0EC'));soft(g,28,()=>ell(g,560,V*.79,340,44,'rgba(60,52,44,.45)'));mugShape(g,460,V*.78,430,'#FFFDF8','#E5DCCE','#A89A86');steam(g,460,V*.36,220)},
mugDetail(g,V){
  rect(g,0,0,1000,V*.62,lin(g,0,0,1000,V*.6,'#5A7767','#8FA78C','#DCD9B4'));layer(g,14,q=>bokeh(q,60,V*.62,['#FFF4C8','#E9F2C6','#BFD8AA','#fff'],18,60));
  g.save();g.translate(0,V*.6);wood(g,V*.4,'#9A673C','#BD8A58',4);g.restore();
  soft(g,10,()=>poly(g,[[620,V*.33],[1000,V*.27],[1000,V*.66],[640,V*.64]],'#2b2f34'));soft(g,20,()=>ell(g,480,V*.82,320,40,'rgba(30,14,2,.65)'));
  mugShape(g,400,V*.81,430,'#F6EFE3','#D8C9B3','#8D7A63');steam(g,400,V*.5,320);
  for(let i=0;i<3;i++){const x=740+i*70,y=V*(.85+i*.018);soft(g,6,()=>ell(g,x+8,y+12,52,16,'rgba(30,14,2,.6)'));ell(g,x,y,52,36,rad(g,x-14,y-16,60,'#E8B877','#B67A3A','#84501e'));for(let k=0;k<16;k++)ell(g,x+rnd(-36,36),y+rnd(-22,18),rnd(3,6),rnd(2,4),'#4a2610')}
},
candle(g,V){
  rect(g,0,0,1000,V,lin(g,0,0,0,V,'#17251F','#22372E','#0F1915'));layer(g,10,q=>bokeh(q,26,V,['#E8A34A','#F3C777','#B8692B'],12,44,.05,.5));
  rect(g,0,V*.78,1000,V*.22,lin(g,0,V*.78,0,V,'#2C221A','#15100B'));soft(g,60,()=>ell(g,500,V*.35,300,260,'rgba(255,170,70,.38)'));
  const x=500,y=V*.86,w=340,h=V*.46;soft(g,20,()=>ell(g,x,y,220,30,'rgba(0,0,0,.8)'));
  rr(g,x-w/2,y-h,w,h,26,lin(g,x-w/2,0,x+w/2,0,[0,'rgba(210,220,214,.5)'],[.08,'rgba(90,104,96,.5)'],[.5,'rgba(150,120,80,.35)'],[.92,'rgba(80,94,86,.5)'],[1,'rgba(230,236,232,.55)']));
  rr(g,x-w/2+12,y-h*.8,w-24,h*.8-12,18,lin(g,0,y-h*.8,0,y,'#FFE2AE','#EBC48E','#A9855C'));ell(g,x,y-h*.8,w/2-12,24,rad(g,x,y-h*.8,w/2,'#FFF6DC','#FFDFA2','#D9A561'));rect(g,x-3,y-h*.9,6,h*.11,'#2a1a0c');
  soft(g,9,()=>ell(g,x,y-h*.98,22,54,'rgba(255,190,80,.9)'));g.beginPath();g.moveTo(x,y-h*1.16);g.bezierCurveTo(x+36,y-h,x+26,y-h*.9,x,y-h*.885);g.bezierCurveTo(x-26,y-h*.9,x-36,y-h,x,y-h*1.16);g.fillStyle=lin(g,0,y-h*1.16,0,y-h*.885,'#FFD36B','#FFF8DC','#6FA8FF');g.fill();
  rr(g,x-104,y-h*.56,208,h*.36,3,'#F4EBDC');txt(g,'CEDAR',x,y-h*.4,38,'#2c3a30',300,'center');txt(g,'& AMBER',x,y-h*.32,22,'#2c3a30',700,'center');txt(g,'소이 캔들 220g',x,y-h*.25,14,'#5d6b60',400,'center');
},
dashboard(g,V){
  rect(g,0,0,1000,V,'#F6F7F9');rect(g,0,0,170,V,'#1F2937');txt(g,'SalesBoard',22,38,17,'#fff',700);
  ['개요','주문 관리','상품','고객','정산','리포트','설정'].forEach((t,i)=>{if(!i)rr(g,12,62,146,30,5,'#374151');rr(g,24,71+i*36,12,12,3,i?'#6B7280':'#60A5FA');txt(g,t,46,82+i*36,12,i?'#9CA3AF':'#fff',i?400:600)});
  rect(g,170,0,830,46,'#fff');rect(g,170,46,830,1,'#E5E7EB');txt(g,'2026년 11월 매출 현황',192,29,15,'#111827',700);rr(g,880,11,100,25,4,'#2563EB');txt(g,'보고서 저장',930,28,11,'#fff',600,'center');
  g.lineWidth=1;g.strokeStyle='#E5E7EB';
  [['총 매출','₩48,290,000','+12.4%'],['주문 수','1,284건','+8.1%'],['전환율','3.62%','+0.4%p'],['반품률','1.08%','-0.2%p']].forEach((a,i)=>{const x=192+i*200;rr(g,x,64,186,78,6,'#fff');g.stroke();txt(g,a[0],x+14,86,11,'#6B7280',400);txt(g,a[1],x+14,112,19,'#111827',700);txt(g,a[2],x+14,131,10.5,'#059669',600)});
  rr(g,192,158,520,250,6,'#fff');g.stroke();txt(g,'일별 매출',208,182,12.5,'#111827',700);for(let i=0;i<5;i++)rect(g,226,205+i*42,470,.7,'#EEF0F3');
  const d=[];for(let i=0;i<30;i++)d.push([226+i*16,360-i*3.4-Math.sin(i*.8)*22-rnd(0,20)]);
  poly(g,[...d,[d[29][0],373],[226,373]],lin(g,0,220,0,373,'rgba(37,99,235,.28)','rgba(37,99,235,0)'));
  g.strokeStyle='#2563EB';g.lineWidth=2.2;g.lineJoin='round';g.beginPath();d.forEach((q,i)=>i?g.lineTo(q[0],q[1]):g.moveTo(q[0],q[1]));g.stroke();for(let i=0;i<10;i++)txt(g,(i*3+1)+'일',232+i*48,391,9,'#9CA3AF',400,'center');
  g.strokeStyle='#E5E7EB';g.lineWidth=1;rr(g,726,158,250,250,6,'#fff');g.stroke();txt(g,'채널별 비중',742,182,12.5,'#111827',700);
  let a0=-1.57;[['스마트스토어',.46,'#10B981'],['쿠팡',.27,'#2563EB'],['자사몰',.18,'#F59E0B'],['기타',.09,'#EF4444']].forEach((c,i)=>{g.beginPath();g.arc(850,268,58,a0,a0+c[1]*6.283);g.strokeStyle=c[2];g.lineWidth=22;g.stroke();a0+=c[1]*6.283;rr(g,744+(i%2)*116,360+(i>>1)*20,9,9,2,c[2]);txt(g,`${c[0]} ${Math.round(c[1]*100)}%`,758+(i%2)*116,368+(i>>1)*20,10,'#374151',400)});
  rr(g,192,424,784,V-444,6,'#fff');g.strokeStyle='#E5E7EB';g.lineWidth=1;g.stroke();['주문번호','상품명','고객','금액','상태'].forEach((t,i)=>txt(g,t,[208,320,580,720,880][i],447,10.5,'#6B7280',600));
  const nm=['모이스처 세럼 30ml','핸드메이드 머그 350ml','시더 앰버 캔들','원두 블렌드 200g','린넨 에코백'];
  for(let y=456,i=0;y<V-44;y+=26,i++){rect(g,193,y,782,.8,'#EEF0F3');txt(g,'20261129-'+(1024-i*7),208,y+17,10.5,'#374151',400);txt(g,nm[i%5],320,y+17,10.5,'#111827',400);txt(g,['김*지','이*준','박*서','최*우','정*아'][i%5],580,y+17,10.5,'#374151',400);txt(g,'₩'+(19+i*7)+',900',720,y+17,10.5,'#111827',600);rr(g,876,y+6,56,15,7,i%3?'#DCFCE7':'#FEF3C7');txt(g,i%3?'배송 완료':'준비 중',904,y+17,9,i%3?'#166534':'#92400E',600,'center')}
},
mobile(g,V){
  rect(g,0,0,1000,V,'#fff');txt(g,'9:41',70,82,44,'#111',700);rr(g,860,48,74,34,9,'#111');txt(g,'주문 내역',500,200,52,'#111',700,'center');rect(g,0,238,1000,2,'#eee');
  ['전체','배송 중','완료','취소'].forEach((t,i)=>{rr(g,50+i*220,272,200,76,38,i?'#F3F4F6':'#111827');txt(g,t,150+i*220,322,34,i?'#374151':'#fff',600,'center')});
  const c=[['#E9CBB5','#8A430F'],['#E5DCCE','#A89A86'],['#22372E','#FFDFA2'],['#C49A6C','#3C1F0C'],['#DCE9F5','#2563EB']];
  for(let i=0;i<5;i++){const y=400+i*330;rr(g,50,y,900,296,28,'#fff');g.strokeStyle='#E5E7EB';g.lineWidth=2.5;g.stroke();rr(g,82,y+36,190,190,20,lin(g,82,y,272,y+220,c[i][0],c[i][1]));rr(g,140,y+80,74,116,16,'rgba(255,255,255,.72)');txt(g,['모이스처 세럼','머그 350ml','시더 캔들','원두 200g','에코백'][i],306,y+90,42,'#111',700);txt(g,'11월 '+(28-i*3)+'일 주문 · 수량 1',306,y+144,32,'#6B7280',400);txt(g,'₩'+(19+i*8)+',900',306,y+208,42,'#111',700);rr(g,690,y+166,226,70,14,'#2563EB');txt(g,'배송 조회',803,y+212,32,'#fff',600,'center')}
  rect(g,0,V-190,1000,190,'#FAFAFA');rect(g,0,V-190,1000,2,'#e5e5e5');['홈','검색','주문','내 정보'].forEach((t,i)=>{rr(g,96+i*230,V-160,56,56,14,i==2?'#2563EB':'#C4C8CE');txt(g,t,124+i*230,V-58,28,i==2?'#2563EB':'#6B7280',600,'center')});
},
city(g,V){
  rect(g,0,0,1000,V,lin(g,0,0,0,V*.7,'#070B1E','#16224A','#4B3B6B','#B0617A'));for(let i=0;i<150;i++)ell(g,rnd(0,1000),V*rnd(0,.35),rnd(.4,1.3),rnd(.4,1.3),'rgba(255,255,255,.7)');
  const hz=V*.72;
  for(let L=0;L<3;L++){let x=-20;while(x<1000){const w=rnd(34,92),h=V*rnd([.22,.16,.1][L],[.5,.36,.24][L]);rect(g,x,hz-h,w,h,lin(g,x,0,x+w,0,['#2A3157','#1A2143','#0E142D'][L],'#0a0f24'));for(let yy=hz-h+8;yy<hz-6;yy+=10)for(let xx=x+5;xx<x+w-6;xx+=8)if(R()<.42)rect(g,xx,yy,4,5.4,['#FFD98A','#FFE9B8','#9FD0FF','#FFB766'][R()*4|0]);x+=w+rnd(-4,10)}}
  rect(g,470,V*.2,16,hz-V*.2,'#39406b');poly(g,[[476,V*.2],[478,V*.07],[480,V*.2]],'#aab');ell(g,478,V*.22,28,13,'#5963a0');soft(g,8,()=>ell(g,478,V*.22,30,12,'rgba(120,190,255,.8)'));
  rect(g,0,hz,1000,V-hz,lin(g,0,hz,0,V,'#3A2F55','#0B1027'));for(let i=0;i<900;i++){const y=hz+Math.pow(R(),1.3)*(V-hz);rect(g,rnd(-20,1000),y,rnd(8,46),rnd(.8,2.2),['rgba(255,217,138,','rgba(159,208,255,','rgba(255,140,120,'][R()*3|0]+rnd(.08,.5)+')')}
  g.strokeStyle='#FFE2A6';g.lineWidth=3;g.beginPath();g.moveTo(0,hz+16);g.quadraticCurveTo(500,hz-18,1000,hz+16);g.stroke();
  soft(g,3,()=>{for(let x=0;x<=1000;x+=25)ell(g,x,hz+16-17*(1-Math.pow((x-500)/500,2)),4,4,'#FFF1C4')});
},
ridge(g,V){
  rect(g,0,0,1000,V,lin(g,0,0,0,V,'#9CC4E4','#E7EEF0','#F8E9CF'));soft(g,30,()=>ell(g,720,V*.24,120,120,'rgba(255,250,220,.95)'));
  [['#A9C0CC',.36,40],['#86A6B2',.45,46],['#5F8890',.54,50],['#3F6A68',.64,52],['#274B43',.75,44]].forEach((a,i)=>{hills(g,V,V*a[1],a[2],lin(g,0,V*a[1]-50,0,V*a[1]+V*.2,a[0],i<4?'#DCE6E4':'#1a352e'),i*1.7+1);soft(g,16,()=>{for(let k=0;k<5;k++)ell(g,rnd(0,1000),V*(a[1]+.09),rnd(120,260),rnd(8,18),'rgba(255,255,255,.35)')})});
  for(let i=0;i<190;i++){const x=rnd(-10,1010),y=V*rnd(.8,1.04),h=rnd(34,92);for(let k=0;k<5;k++)poly(g,[[x,y-h+k*h*.17],[x+h*(.07+k*.04),y-h*.72+k*h*.17],[x-h*(.07+k*.04),y-h*.72+k*h*.17]],`rgb(${14+rnd(0,22)},${40+rnd(0,36)},${30+rnd(0,22)})`)}
},
brunch(g,V){
  rect(g,0,0,1000,V,lin(g,0,0,1000,V,'#F4F2EF','#DEDAD4'));
  soft(g,2,()=>{for(let i=0;i<16;i++){g.strokeStyle=`rgba(120,120,128,${rnd(.1,.3)})`;g.lineWidth=rnd(1,4);g.beginPath();let x=rnd(-100,900),y=rnd(0,V);g.moveTo(x,y);for(let k=0;k<6;k++)g.lineTo(x+=rnd(40,140),y+=rnd(-50,70));g.stroke()}});
  const cx=490,cy=V*.52;saucer(g,cx,cy,335);
  g.save();g.translate(cx-70,cy-20);g.rotate(-.25);soft(g,9,()=>rr(g,-158,-108,330,250,46,'rgba(60,30,8,.5)'));rr(g,-165,-120,330,250,50,lin(g,0,-120,0,130,'#C98B49','#8F5521'));rr(g,-148,-104,296,218,42,'#EBC58D');
  for(let i=0;i<420;i++)ell(g,rnd(-138,138),rnd(-95,105),rnd(1,4.5),rnd(1,3.6),R()<.5?'rgba(150,96,40,.38)':'rgba(255,240,208,.5)');
  for(let i=0;i<9;i++){g.save();g.translate(-128+i*31,-12);g.rotate(.22);soft(g,3,()=>ell(g,6,4,24,92,'rgba(50,60,10,.5)'));ell(g,0,0,24,92,lin(g,-24,0,24,0,'#5F8A2E','#CFE08A','#E7EDAE'));g.restore()}g.restore();
  const ex=cx+96,ey=cy+74;soft(g,7,()=>ell(g,ex+6,ey+10,128,108,'rgba(60,40,10,.45)'));g.beginPath();for(let a=0;a<6.3;a+=.2){const r=118+Math.sin(a*3)*12+rnd(-4,4);g.lineTo(ex+Math.cos(a)*r,ey+Math.sin(a)*r*.88)}g.closePath();g.fillStyle=rad(g,ex,ey,130,'#fff','#FFFDF6','#EFE2C4');g.fill();
  ell(g,ex+6,ey-6,50,47,rad(g,ex-8,ey-22,66,'#FFD75A','#FDB022','#E58A0A'));soft(g,4,()=>ell(g,ex-10,ey-24,14,8,'rgba(255,255,255,.85)'));for(let i=0;i<70;i++)ell(g,ex+rnd(-90,90),ey+rnd(-70,70),rnd(.8,2.4),rnd(.8,2.2),'rgba(40,28,20,.75)');
  for(let i=0;i<6;i++){const a=2.2+i*.34,x=cx+Math.cos(a)*250,y=cy+Math.sin(a)*235;soft(g,5,()=>ell(g,x+5,y+8,36,34,'rgba(60,10,0,.45)'));ell(g,x,y,36,35,rad(g,x-12,y-14,46,'#FF8A6B','#DE3A24','#9C1B10'));soft(g,2,()=>ell(g,x-12,y-14,9,6,'rgba(255,255,255,.8)'))}
  for(let i=0;i<14;i++)leaf(g,cx+rnd(90,210),cy-rnd(120,220),rnd(40,90),rnd(11,22),rnd(-1,2.4),'#7BB04C','#386B2B');
  rr(g,905,V*.2,16,V*.6,8,lin(g,905,0,921,0,'#fff','#8f9194','#d5d6d8'));rr(g,893,V*.16,40,V*.2,16,lin(g,893,0,933,0,'#fff','#9b9da0','#d5d6d8'));
},
logo(g,V){
  g.save();g.translate(210,V/2);ell(g,0,0,120,120,'#7A3E1D');ell(g,0,0,104,104,'#F6E7D2');g.rotate(.5);ell(g,0,0,46,76,'#7A3E1D');g.strokeStyle='#F6E7D2';g.lineWidth=9;g.beginPath();g.moveTo(0,-80);g.bezierCurveTo(34,-28,-34,28,0,80);g.stroke();g.restore();
  txt(g,'MORNING',375,V/2-4,86,'#5B2C12',800);txt(g,'ROAST COFFEE',379,V/2+62,52,'#B2703C',300);
},
flower(g,V){
  rect(g,0,0,1000,V,lin(g,0,0,1000,V,'#6C8F4E','#A6BF72','#486B3D'));layer(g,20,q=>bokeh(q,50,V,['#F3E7A4','#DDE9B0','#8FB062','#fff'],30,80));
  [[860,V*.25,.46],[170,V*.72,.5],[520,V*.48,1]].forEach(([x,y,k],n)=>{const f=g=>{
    g.strokeStyle='#4F7A38';g.lineWidth=16*k;g.beginPath();g.moveTo(x,y);g.quadraticCurveTo(x-30*k,y+200*k,x+30*k,V+60);g.stroke();
    for(let L=0;L<2;L++)for(let i=0;i<17;i++){g.save();g.translate(x,y);g.rotate(i/17*6.283+L*.18);g.beginPath();g.ellipse(170*k,0,130*k,(30-L*4)*k,0,0,7);g.fillStyle=lin(g,50*k,0,300*k,0,'#E9DCEB','#FFFFFF','#F3E9F2');g.fill();g.strokeStyle='rgba(150,120,160,.35)';g.lineWidth=1.6*k;g.beginPath();g.moveTo(60*k,0);g.lineTo(285*k,0);g.stroke();g.restore()}
    ell(g,x,y,78*k,78*k,rad(g,x-20*k,y-24*k,96*k,'#FFD84A','#F0A40F','#B86D06'));for(let i=0;i<260;i++){const a=i*2.4,d=Math.sqrt(i)*4.6*k;ell(g,x+Math.cos(a)*d,y+Math.sin(a)*d,3*k,3*k,i%2?'#C97F0A':'#FFE27A')}};
    n<2?layer(g,13,f):f(g)});
},
portrait(g,V){
  rect(g,0,0,1000,V,lin(g,0,0,0,V,'#E9A766','#D98A5B','#8B5A57','#3C3A4E'));
  layer(g,18,q=>{bokeh(q,50,V,['#FFE3A6','#FFC878','#FFF3D2','#F29A5C'],20,70,0,.65);for(let i=0;i<12;i++)ell(q,rnd(0,1000),V*rnd(.55,.75),rnd(90,200),rnd(40,90),`rgba(60,50,60,${rnd(.2,.5)})`)});soft(g,50,()=>ell(g,700,V*.24,200,200,'rgba(255,240,190,.9)'));
  const x=480,sh=V*.64;g.beginPath();g.moveTo(x-390,V);g.bezierCurveTo(x-380,sh+60,x-230,sh+10,x-110,sh-30);g.lineTo(x+110,sh-30);g.bezierCurveTo(x+230,sh+10,x+380,sh+60,x+390,V);g.closePath();g.fillStyle=lin(g,x-390,sh,x+390,V,'#3E4A5B','#5A6878','#2B3340');g.fill();
  g.save();g.clip();for(let yy=sh-40;yy<V;yy+=11)for(let xx=x-390;xx<x+390;xx+=13){g.strokeStyle=`rgba(${170+rnd(0,50)},${180+rnd(0,40)},200,.24)`;g.lineWidth=2.6;g.beginPath();g.moveTo(xx,yy);g.lineTo(xx+6,yy+7);g.lineTo(xx+12,yy);g.stroke()}g.restore();
  g.beginPath();g.moveTo(x-168,sh+20);g.bezierCurveTo(x-240,sh-330,x-150,sh-520,x,sh-520);g.bezierCurveTo(x+150,sh-520,x+240,sh-330,x+168,sh+20);g.bezierCurveTo(x+90,sh+76,x-90,sh+76,x-168,sh+20);g.fillStyle=lin(g,x-200,0,x+210,0,'#1E1411','#3B251B','#6B4025');g.fill();
  g.save();g.clip();for(let i=0;i<620;i++){const t=rnd(-1,1);g.strokeStyle=t>.35?`rgba(255,200,130,${rnd(.08,.4)})`:`rgba(${90+rnd(0,40)},58,38,${rnd(.1,.4)})`;g.lineWidth=rnd(.7,2);g.beginPath();g.moveTo(x+t*40,sh-520);g.bezierCurveTo(x+t*230,sh-420,x+t*230,sh-180,x+t*150+rnd(-16,16),sh+60);g.stroke()}g.restore();
  g.strokeStyle='rgba(255,226,170,.85)';soft(g,3,()=>{g.lineWidth=7;g.beginPath();g.moveTo(x+60,sh-512);g.bezierCurveTo(x+170,sh-480,x+226,sh-320,x+176,sh-10);g.stroke();g.lineWidth=6;g.beginPath();g.moveTo(x+190,sh+8);g.bezierCurveTo(x+300,sh+40,x+370,sh+100,x+388,V);g.stroke()});
},
sticker(g,V){
  const x=500,y=V*.54;g.lineJoin='round';
  const body=()=>{g.beginPath();g.moveTo(x-300,y-330);g.lineTo(x-120,y-250);g.quadraticCurveTo(x,y-280,x+120,y-250);g.lineTo(x+300,y-330);g.quadraticCurveTo(x+350,y-60,x+330,y+60);g.quadraticCurveTo(x+280,y+330,x,y+330);g.quadraticCurveTo(x-280,y+330,x-330,y+60);g.quadraticCurveTo(x-350,y-60,x-300,y-330);g.closePath()};
  body();g.lineWidth=70;g.strokeStyle='#fff';g.stroke();body();g.fillStyle=lin(g,0,y-330,0,y+330,'#FFC36B','#F79A3E');g.fill();g.lineWidth=16;g.strokeStyle='#5A3316';g.stroke();
  [-130,130].forEach(d=>{ell(g,x+d,y-10,40,52,'#3B2110');ell(g,x+d+14,y-28,14,16,'#fff');ell(g,x+d*1.75,y+90,52,30,'rgba(255,110,110,.55)')});
  poly(g,[[x-28,y+60],[x+28,y+60],[x,y+90]],'#D9566B');g.strokeStyle='#5A3316';g.lineWidth=13;g.lineCap='round';g.beginPath();g.moveTo(x-70,y+120);g.quadraticCurveTo(x-34,y+156,x,y+96);g.quadraticCurveTo(x+34,y+156,x+70,y+120);g.stroke();
  for(const s of[-1,1])for(let i=0;i<3;i++){g.beginPath();g.moveTo(x+s*210,y+50+i*36);g.lineTo(x+s*380,y+20+i*48);g.stroke()}
}
};
const ALPHA={serumAlpha:1,logo:1,sticker:1},FLAT={dashboard:1,mobile:1};
let noise;
function grain(g,w,h){
  if(!noise){noise=document.createElement('canvas');noise.width=noise.height=256;const n=noise.getContext('2d'),d=n.createImageData(256,256),r=rng(7);for(let i=0;i<d.data.length;i+=4){const v=r()*255|0;d.data[i]=d.data[i+1]=d.data[i+2]=v;d.data[i+3]=255}n.putImageData(d,0,0)}
  g.save();g.setTransform(1,0,0,1,0,0);g.globalCompositeOperation='overlay';g.globalAlpha=.11;g.fillStyle=g.createPattern(noise,'repeat');g.fillRect(0,0,w,h);g.restore();
}
function paint(it,long){
  const k=Math.min(1,long/Math.max(it.w,it.h)),w=Math.max(1,Math.round(it.w*k)),h=Math.max(1,Math.round(it.h*k)),c=document.createElement('canvas');c.width=w;c.height=h;
  const g=c.getContext('2d',long<=700?{willReadFrequently:true}:undefined);
  if(it.bitmap){g.imageSmoothingQuality='high';g.drawImage(it.bitmap,0,0,w,h);return c}
  S=w/1000;R=rng(it.seed||11);g.scale(S,S);P[it.scene](g,1000*h/w);
  if(!FLAT[it.scene]&&!ALPHA[it.scene]&&long>700)grain(g,w,h);
  return c;
}
return{paint,ALPHA};
})();
