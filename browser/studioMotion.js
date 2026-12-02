// Export only reconstructed motion and public map geometry, not raw avatars or input logs.
export function makeStudioMotion(replay,steps){
 const first=steps[0],physics=first?.physics;
 if(!physics||!Array.isArray(physics.bodies)||!Array.isArray(physics.shapes)||!Array.isArray(physics.fixtures))throw new Error("Replay map geometry is unavailable.");
 const ppm=physics.ppm??15,discRadius=physics.discRadius??1;
 const players=Array.from({length:replay.playerArray.length},(_,i)=>({name:String(replay.playerArray[i]?.userName??replay.playerArray[i]?.name??replay.playerArray[i]?.username??"Player "+(i+1))}));
 const bodyFrames=steps.map(state=>Array.from(state.physics?.bodies??[],(b,index)=>b&&Array.isArray(b.p)&&[b.p[0],b.p[1],b.a??0].every(Number.isFinite)?{index,x:b.p[0],y:b.p[1],a:b.a??0}:null).filter(Boolean));
 const frames=steps.map(state=>Array.from(state.discs??[],(d,index)=>d&&index<players.length&&[d.x,d.y,d.a??0].every(Number.isFinite)?{index,x:d.x,y:d.y,a:d.a??0,dead:!!d.diedThisStep}:null).filter(Boolean));
 return {format:"bonk-replay-motion",version:1,ppm,discRadius,map:{physics:{...physics,ppm,bro:physics.bro?.length?physics.bro:physics.bodies.map((_,i)=>i)},m:{n:replay.meta?.mn??"Replay map",a:replay.meta?.ma??""},spawns:first.spawns??[],capZones:first.capZones??[]},players,frames,bodyFrames,effects:frames.flatMap((frame,i)=>frame.filter(d=>d.dead).map(d=>({frame:i,type:'death',x:d.x*ppm,y:-d.y*ppm})))};
}
