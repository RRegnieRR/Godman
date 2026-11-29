'use strict';
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const T=require('../vendor/three.r128.min.js');
require('../src/runtime/planet-terrain');
require('../src/runtime/planet-ground');
require('../src/runtime/planetary-sky');
const game=fs.readFileSync(require.resolve('../src/game.js'),'utf8');
const section=(a,b)=>game.slice(game.indexOf(a),game.indexOf(b,game.indexOf(a)+a.length));
const planets=[],sun={isStar:true},tex=()=>new T.Texture();
const addPlanet=p=>{
  p.mesh=new T.Mesh(new T.SphereGeometry(p.r,12,8),new T.MeshStandardMaterial());
  planets.push(p);return p;
};
const context={window:{},planets,sun,RE:637100,AU:14960000000,LYS:9e14,DAY:86400,
  V3:(...args)=>new T.Vector3(...args),orbitPos:()=>new T.Vector3(),THREE:T,
  addPlanet,addStar:p=>addPlanet({...p,isStar:true,emissive:true}),rocky:tex,banded:tex,earthlike:tex,
  starTex:tex,landGreen(){},landBright(){},cloudTex:tex(),addOrbitLine(){},byName:n=>planets.find(p=>p.name===n),
  setMotion(p,spin,parent,period,R){if(parent)p.orbit={parent,R};},
  geology:global.GodmanPlanetTerrain,planetGround:new global.GodmanPlanetGround(T,.1,()=>0)};
vm.createContext(context);
const run=s=>vm.runInContext(s,context);
run(fs.readFileSync(require.resolve('../src/data/nasa-exoplanets.js'),'utf8'));
run(section('  // ===== PROXIMA CENTAURI','  // ===== REAL MOTION'));
run(section('  setMotion(proxima,','  // ===== SAGITTARIUS'));
run(section('  function preparePlanetAppearance','  const cloudWorld'));
const fixed=planets.filter(p=>!p.isStar);
assert.equal(fixed.length,128);
function check(p){
  const e=p.exoplanet;
  assert.ok(e&&Number.isFinite(e.kelvin)&&e.kelvin>0,p.name);
  const colors=p.mesh.geometry.attributes.color;
  assert.ok(colors&&colors.array.every(Number.isFinite),p.name);
  const n=new T.Vector3(1,2,3).normalize();
  assert.ok(Number.isFinite(context.geology.radius(p,n,.1,()=>0)),p.name);
  assert.equal(global.GodmanSkyProfile(p),e.sky,p.name);
  if(e.type==='cloud')assert.ok(e.sky.clouds.length&&p.weatherShader,p.name);
  return e;
}
fixed.forEach(check);
assert.equal(new Set(fixed.map(p=>p.exoplanet.seed)).size,fixed.length);
assert.equal(context.byName('55 Cancri e').exoplanet.type,'volcanic');
assert.ok(context.byName('TRAPPIST-1b').exoplanet.kelvin>context.byName('TRAPPIST-1h').exoplanet.kelvin);
const star={isStar:true,luminosity:.72,center:new T.Vector3()};
Object.assign(context,{streamedStar:star,earth:{r:637100},streamedPalette:Array.from({length:8},tex),
  streamedPlanets:Array.from({length:8},()=>({...addPlanet({r:637100}),orbit:{parent:star},prevCenter:new T.Vector3(),
    spinAxis:new T.Vector3(0,1,0),center:new T.Vector3(),labelEntry:{w:new T.Vector3()}})),
  refreshStreamedOrbitLine(){},setStreamedPlanetActive(p,active){p.active=active;},toast(){}});
run(section('  function cellHash','  function setStreamedPlanetActive'));
run(section('  function configureStreamedPlanets','  function unloadStreamedPlanets'));
function visit(id){
  star.name='MW-'+id;
  context.configureStreamedPlanets(id,'sample:'+id);
  return context.streamedPlanets.filter(p=>p.active).map(p=>{
    const e=check(p),map=context.streamedPalette.indexOf(p.tex),giant=e.type==='cloud';
    assert.equal([3,5,7].includes(map),giant);
    assert.equal(!!p.weatherShader,giant);
    return [p.name,e.kelvin,e.type,map,...p.mesh.geometry.attributes.color.array.slice(0,3)];
  });
}
const first=visit(1);
for(let i=2;i<=32;i++)visit(i);
assert.deepEqual(visit(1),first);
console.log('PASS: all 128 fixed exoplanets and 32 generated systems, including repeat visits and pooled world types.');
