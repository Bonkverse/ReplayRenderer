// Export only reconstructed motion and public map geometry, not raw avatars or input logs.

// Export only finite, explicitly understood fields. No raw game state or avatar data.
export function extractStudioEffects(steps,ppm,discRadius){
 const particles=[],worldFrames=[];let previous=new Map(),lastRound=null;
 for(let frame=0;frame<steps.length;frame++){
  const state=steps[frame],discs=state.discs||[],now=new Map();
  for(let i=0;i<discs.length;i++){const d=discs[i];if(!d||![d.x,d.y].every(Number.isFinite))continue;now.set(i,d);const prev=previous.get(i);if(frame&&(!prev||prev.diedThisStep)&&!d.diedThisStep)particles.push({frame,type:'respawn',x:d.x*ppm,y:-d.y*ppm});if(d.diedThisStep&&!prev?.diedThisStep)particles.push({frame,type:'death',x:d.x*ppm,y:-d.y*ppm});
   if(prev&&!d.diedThisStep&&[d.xv,d.yv,prev.xv,prev.yv].every(Number.isFinite)){const change=Math.hypot(d.xv-prev.xv,d.yv-prev.yv);if(change>8)particles.push({frame,type:'impact',x:d.x*ppm,y:-d.y*ppm,strength:Math.min(3,change/12)});}
  }
  if(frame)for(const [i,d] of previous)if(!now.has(i)&&!d.diedThisStep)particles.push({frame,type:'death',x:d.x*ppm,y:-d.y*ppm});
  const arrows=Array.from(state.projectiles||[]).filter(d=>d?.type==='arrow'&&[d.x,d.y,d.a].every(Number.isFinite)).map(d=>({x:d.x*ppm,y:-d.y*ppm,a:-d.a,team:Number.isInteger(d.team)?d.team:0}));
  const zones=Array.from(state.capZones||[]).filter(d=>d&&Number.isInteger(d.i)&&Number.isFinite(d.p)&&Number.isFinite(d.l)&&d.l>0).map(d=>({fixture:d.i,progress:Math.max(0,Math.min(1,d.p/d.l)),owner:Number.isInteger(d.o)?d.o:-1,team:Number.isInteger(d.ot)?d.ot:-1}));
  // rc changes identify round transitions. fte===0 is the verified end sentinel.
  const round=Number.isInteger(state.rc)?state.rc:null;
  worldFrames.push({arrows,zones,roundStart:frame>0&&round!==null&&lastRound!==null&&round!==lastRound,roundEnd:state.fte===0&&steps[frame-1]?.fte!==0});
  previous=now;lastRound=round;
 }
 return {particles:particles.slice(0,10000),worldFrames};
}

export function makeStudioMotion(replay,steps){
 const first=steps[0],physics=first?.physics;
 if(!physics||!Array.isArray(physics.bodies)||!Array.isArray(physics.shapes)||!Array.isArray(physics.fixtures))throw new Error("Replay map geometry is unavailable.");
 const ppm=physics.ppm??15,discRadius=physics.discRadius??1;
 const players=Array.from({length:replay.playerArray.length},(_,i)=>({name:String(replay.playerArray[i]?.userName??replay.playerArray[i]?.name??replay.playerArray[i]?.username??"Player "+(i+1))}));
 const bodyFrames=steps.map(state=>Array.from(state.physics?.bodies??[],(b,index)=>b&&Array.isArray(b.p)&&[b.p[0],b.p[1],b.a??0].every(Number.isFinite)?{index,x:b.p[0],y:b.p[1],a:b.a??0}:null).filter(Boolean));
 const frames=steps.map(state=>Array.from(state.discs??[],(d,index)=>d&&index<players.length&&[d.x,d.y,d.a??0].every(Number.isFinite)?{index,x:d.x,y:d.y,a:d.a??0,dead:!!d.diedThisStep}:null).filter(Boolean));
 const fx=extractStudioEffects(steps,ppm,discRadius);
 return {format:"bonk-replay-motion",version:1,ppm,discRadius,map:{physics:{...physics,ppm,bro:physics.bro?.length?physics.bro:physics.bodies.map((_,i)=>i)},m:{n:replay.meta?.mn??"Replay map",a:replay.meta?.ma??""},spawns:first.spawns??[],capZones:first.capZones??[]},players,frames,bodyFrames,effects:fx.particles,worldFrames:fx.worldFrames};
}
