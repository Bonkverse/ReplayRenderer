import {createSoundRecorder} from './exportAudio.js';
// Read only original game audio assets; never execute imported replay content.
export async function captureStudioAudio({engine,handler}){
 const e=engine, strings=(typeof GameResources!=='undefined'&&GameResources.soundStrings)||{};
 const decoder=new OfflineAudioContext(2,1,48000),buffers=new Map(),assets={};
 await Promise.all(Object.entries(strings).map(async([type,uri])=>{if(typeof uri!=='string'||!uri)return;try{const res=await fetch(uri);if(!res.ok)return;const blob=await res.blob();if(blob.size>1000000)return;const bytes=await blob.arrayBuffer();const buffer=await decoder.decodeAudioData(bytes);buffers.set(type,buffer);const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(blob);});assets[type]=data;}catch(err){console.warn('Studio sound unavailable',type,err);}}));
 let time=0;const recorder=createSoundRecorder({now:()=>time,buffers});const game=e.core.game;
 for(let i=0;i<=e.computed;i++){time=i/30;const original=game.soundManager;try{game.soundManager=recorder;recorder.resetSumVols();handler.render(e.steps[Math.max(0,i-1)],e.steps[i],0,e.replay.gameSettings,e.resolver.at(i),i);}finally{game.soundManager=original;}if(i%12===0)await new Promise(requestAnimationFrame);}
 const events=recorder.events.filter(ev=>Object.hasOwn(assets,ev.type));return {events,assets:Object.fromEntries([...new Set(events.map(ev=>ev.type))].map(type=>[type,assets[type]]))};
}
