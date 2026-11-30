'use strict';
const assert=require('node:assert/strict');
const T=require('../vendor/three.r128.min.js');
require('../src/runtime/planet-terrain');
require('../src/runtime/planet-ground');
const geology=global.GodmanPlanetTerrain;
const names='Mercury Venus Moon Mars Phobos Deimos Io Europa Ganymede Callisto Enceladus Rhea Titan Iapetus Triton Ceres Pluto Charon Haumea Makemake Eris Jupiter Saturn Uranus Neptune'.split(' ');
const cloudNames=['Jupiter','Saturn','Uranus','Neptune','51 Pegasi b'];
function body(name,r){
  return {name,r,center:new T.Vector3(),mesh:new T.Mesh(new T.SphereGeometry(r,64,40),new T.MeshStandardMaterial())};
}
const samples=Array.from({length:200},(_,i)=>new T.Vector3(Math.cos(i*1.31),Math.sin(i*.73),Math.sin(i*1.13)).normalize());
for(const name of [...names,'51 Pegasi b','Proxima b','TRAPPIST-1h','MW-04392011 c']){
  const p=body(name,173700),big={...p,r:p.r*10};
  const heights=samples.map(n=>geology.radius(p,n,.1,()=>0)-p.r);
  assert.ok(heights.every(Number.isFinite)&&Math.max(...heights)-Math.min(...heights)>1,name+' lacks relief');
  assert.equal(geology.profile(p).type==='cloud',cloudNames.includes(name),name);
  samples.forEach((n,i)=>{
    assert.ok(Math.abs(geology.radius(big,n,1,()=>0)/10-p.r-heights[i])<1e-7,name+' changes with scale');
  });
}
const archive=body('Catalog test',123456);
archive.archiveData={radiusEarth:3,eqTemp:300};
assert.equal(geology.profile(archive).type,'cloud');
archive.name='Catalog ice';archive.archiveData={radiusEarth:1,eqTemp:155};
assert.equal(geology.profile(archive).type,'ice');

const vm=require('node:vm'),fs=require('node:fs');
const catalog={window:{}};
vm.runInNewContext(fs.readFileSync(require.resolve('../src/data/nasa-exoplanets.js'),'utf8'),catalog);
for(const system of catalog.window.GODMAN_NASA_SYSTEMS){
  for(const row of system.planets){
    const [name,radiusEarth]=row,eqTemp=row[5];
    const world={name,r:radiusEarth*637100,archiveData:{radiusEarth,eqTemp}};
    assert.equal(geology.profile(world).type==='cloud',radiusEarth>1.8&&name!=='55 Cancri e',name);
    assert.ok(samples.every(n=>Number.isFinite(geology.radius(world,n,.1,()=>0))),name);
  }
}
const game=fs.readFileSync(require.resolve('../src/game.js'),'utf8');
for(const unit of [.1,1]){
  const p=body('Jupiter',69911000*unit);p.g=24.79;
  const context={p,cloudWorld:b=>geology.profile(b).type==='cloud',pos:new T.Vector3(),prevPos:new T.Vector3(),
    up:new T.Vector3(),vel:new T.Vector3(17,-300,0),airCarry:p,grounded:false,PLAYER_FEET:1,
    worldMeters:m=>m*unit,surfaceR:b=>b.r-650*unit,toast(){}};
  vm.runInNewContext(game.slice(game.indexOf('  function landOn('),game.indexOf('  function toggleTarget(')),context);
  context.landOn(p,new T.Vector3(0,p.r-650*unit,0));
  assert.equal(context.grounded,false);
  assert.equal(context.vel.x,17,'The cloud limit removed lateral flight');
  assert.ok(context.vel.y>0&&context.pos.y<p.r,'The cloud limit should reverse descent inside the atmosphere');
}
function settle(s,p,pos,previous){
  for(let i=0;i<500;i++){
    s.update(p,pos,i/60,5);
    if(s.mesh&&s.mesh.geometry!==previous&&!s.pending&&s.originalGlobe&&s.mesh.userData.globe===p.mesh.geometry)return;
  }
  assert.fail('Local mesh failed to settle');
}
// Check actual walking elevations along a transect through each mapped crater.
for(const [latitude,longitude,diameter] of [[-43.3,-11.22,85.29],[9.62,-20.08,96.07],[23.73,-47.49,39.99]]){
  const p=body('Moon',1737000);
  function elevation(fraction){
    const lat=latitude*Math.PI/180+fraction*diameter*500/p.r,lon=longitude*Math.PI/180;
    const dir=new T.Vector3(Math.cos(lat)*Math.cos(lon),Math.sin(lat),-Math.cos(lat)*Math.sin(lon));
    return geology.radius(p,dir,1,()=>0)-p.r;
  }
  assert.ok(elevation(1)>elevation(.4)+500,'Crater wall missing');
  assert.ok(elevation(0)>elevation(.4)+200,'Central uplift missing');
}
for(const unit of [.1,1]){
  const ground=new GodmanPlanetGround(T,unit,cr=>-cr.depth);
  for(const [name,r,scales] of [['Moon',1737000,[1,1,1]],['Haumea',780000,[1.28,.82,.76]],['Phobos',11260,[1.16,1,.83]]]){
    const p=body(name,r*unit),original=p.mesh.geometry;
    p.mesh.scale.set(...scales);
    const pole=new T.Vector3(.00001,1,-.00002).normalize();
    const pos=pole.clone().multiplyScalar(geology.radius(p,pole,unit,()=>0)+1);
    settle(ground,p,pos);
    const mesh=ground.mesh,patch=mesh.userData;
    assert.ok(patch.axes[(patch.axes.length+1)/2]<1,'Boot-scale samples exceed a metre');
    assert.ok(p.mesh.geometry.parameters.widthSegments>original.parameters.widthSegments);
    const built=mesh.geometry;
    for(let k=0;k<30;k++)ground.update(p,pos,k,5);
    assert.equal(mesh.geometry,built,'Stationary ground rebuilt');
    const ray=new T.Raycaster();
    p.mesh.updateMatrixWorld(true);
    // Verify the shared centre vertex directly. A distant ray through a
    // vertex can round outside both incident triangles in Three's raycaster.
    const middle=(mesh.geometry.attributes.position.count-1)/2;
    const centerPoint=new T.Vector3().fromBufferAttribute(mesh.geometry.attributes.position,middle);
    mesh.localToWorld(centerPoint);
    assert.ok(Math.abs(centerPoint.length()-ground.contact(p,pole))<.0001);
    for(const offset of [.17,.65,3.4,19.6,54.1]){
      const dir=patch.anchor.clone().addScaledVector(patch.east,offset).addScaledVector(patch.north,-offset*.3).normalize();
      ray.set(dir.clone().multiplyScalar(p.r*2),dir.clone().negate());
      const rendered=ray.intersectObject(mesh)[0];
      assert.ok(rendered,`Missing terrain intersection on ${name} at offset ${offset}, scale ${unit}`);
      assert.ok(Math.abs(rendered.point.length()-ground.contact(p,dir))<.0001,`Rendered floor and physics disagree on ${name} at ${offset}: ${rendered.point.length()} vs ${ground.contact(p,dir)}`);
    }
    p.craters=[{n:pole.clone(),R:10,depth:2}];p.terrainRevision=1;
    assert.equal(ground.contact(p,pole),null,'A stale tile hid an impact');
    settle(ground,p,pos,built);
    assert.ok(Math.abs(ground.contact(p,pole)-geology.radius(p,pole,unit,cr=>-cr.depth))<.002,`${name} ${unit}: ${ground.contact(p,pole)} vs ${geology.radius(p,pole,unit,cr=>-cr.depth)}`);
    const next=pole.clone().addScaledVector(patch.east,110/p.r).normalize().multiplyScalar(pos.length());
    const old=ground.mesh.userData;
    settle(ground,p,next,mesh.geometry);
    const moved=ground.mesh.userData;
    assert.ok(moved.anchor.equals(old.anchor),'Walking translated the terrain under the observer');
    assert.equal(moved.extent,Math.min(p.r*.72,2*Math.max(1800,5*4500*unit)));
    const u=old.axes.at(-2),v=old.rows.at(-2);
    function vertexAt(data,x,y){
      const ix=data.axes.indexOf(x),iy=data.rows.indexOf(y);
      assert.ok(ix>=0&&iy>=0);
      return new T.Vector3().fromBufferAttribute(data.geometry.attributes.position,iy*data.axes.length+ix);
    }
    assert.ok(vertexAt(moved,u,v).equals(vertexAt(old,u,v)),'The distant ground shifted during a walking update');
    ground.update(null,pos,0,5);
    assert.equal(ground.mesh,null);assert.equal(p.mesh.children.length,0);
    assert.equal(p.mesh.geometry,original);assert.equal(p.mesh.material.stencilWrite,false);
  }
}
// Fly laterally at 300 units/s, brake, then inspect the submitted mesh sizes.
{
  const p=body('Moon',173700),ground=new GodmanPlanetGround(T,.1,()=>0);
  const dir=new T.Vector3(1,0,0),pos=new T.Vector3();
  let time=0;
  function frame(moving){
    if(moving)dir.applyAxisAngle(p.mesh.up,5/p.r);
    pos.copy(dir).multiplyScalar(geology.radius(p,dir,.1,()=>0)+85);
    ground.update(p,pos,time+=1/60,5);
  }
  frame(false);
  assert.ok(ground.mesh&&ground.originalGlobe,'The first lunar frame exposed unfinished terrain');
  assert.equal(ground.mesh.userData.globe,p.mesh.geometry);
  assert.equal(ground.pending,null);
  const fine=ground.mesh.geometry.index.count;
  for(let i=0;i<240;i++)frame(true);
  assert.ok(ground.mesh.geometry.index.count<fine/2,'Fast flight kept walking mesh density');
  for(let i=0;i<150;i++)frame(false);
  const patch=ground.mesh.userData;
  assert.ok(ground.mesh.geometry.index.count>=fine*.8,'Braking failed to restore walking detail');
  assert.ok(Math.min(...patch.axes.slice(1).map((v,i)=>v-patch.axes[i]))<=.5);
}
console.log('PASS: planetary profiles, scale invariance, polar terrain, ellipsoid contact, impacts, local resolution, streaming and orbital cleanup.');

// Exercise the same material hooks Three uses, including reusing a giant slot
// for a solid body. Independent uniforms must survive shared shader programs.
{
  const ground=new GodmanPlanetGround(T,1,()=>0),patterns=new Set();
  for(const name of cloudNames){
    const p=body(name,6e7),mat=p.mesh.material,original=mat.onBeforeCompile;
    ground.configureWeather(p);
    const shader={...T.ShaderLib.standard,uniforms:{}};
    mat.onBeforeCompile(shader);
    assert.ok(shader.vertexShader.includes('weatherDirection=normalize(position)'));
    assert.ok(shader.fragmentShader.includes('diffuseColor.rgb*=deckBrightness'));
    assert.equal(shader.uniforms.weatherTime,ground.clock);
    patterns.add(shader.uniforms.weatherBands.value.toArray().join(','));
    p.name='Reused solid';p.terrainType='ice';
    ground.configureWeather(p);
    assert.equal(mat.onBeforeCompile,original);
  }
  assert.equal(patterns.size,cloudNames.length);
}
for(const [name,r,lat,lon,minRise,maxRise] of [
  ['Mars',3390000,18.65,226.2,16500,22500],['Venus',6052000,65.2,3.3,5000,12000],
  ['Mercury',2440000,31.65,161.98,-3500,-800]
]){
  const p=body(name,r),a=lat*Math.PI/180,b=lon*Math.PI/180;
  const n=new T.Vector3(Math.cos(a)*Math.cos(b),Math.sin(a),-Math.cos(a)*Math.sin(b));
  const altitude=geology.regional(p,n,1);
  assert.ok(altitude>minRise&&altitude<maxRise,name+' landmark relief missing');
  assert.ok(Math.abs(altitude-10*geology.regional({...p,r:r/10},n,.1))<1e-7);
}

// Integrate the game's ground step after releasing movement on a solid world.
{
  const fs=require('node:fs'),vm=require('node:vm');
  const source=fs.readFileSync(require.resolve('../src/game.js'),'utf8');
  const step=source.slice(source.indexOf('      const desiredGround='),source.indexOf('      const n = frameScratch.groundN'));
  for(const gravity of [.006,1.62,3.71,11.2])for(const fps of [30,60,144]){
    const context=vm.createContext({frameScratch:{groundDesired:new T.Vector3()},mv:new T.Vector3(),
      pos:new T.Vector3(),preN:new T.Vector3(0,1,0),groundMotion:new T.Vector3(5,0,0),earth:{},
      landingSlide:new T.Vector3(0,0,3),groundPlanet:{g:gravity},speed:5,groundSpeedNow:0,
      earthInWater:false,rolling:false,dt:1/fps});
    const tick=vm.runInContext('(function(){'+step+'})',context);
    for(let i=0;i<fps/2;i++)tick();
    assert.equal(context.groundMotion.lengthSq()+context.landingSlide.lengthSq(),0);
    assert.ok(context.pos.x<.25&&context.pos.z<.21,'Low gravity caused the boots to slide');
  }
}

{
  const moon=body('Moon',173700),ground=new GodmanPlanetGround(T,.1,()=>0);
  const cached=new T.SphereGeometry(moon.r,192,128),orbital=moon.mesh.geometry;
  ground.preparedGlobes.set(moon,cached);
  ground.buildGlobe=()=>assert.fail('A prepared world rebuilt its approach globe');
  const observer=new T.Vector3(1,0,0).multiplyScalar(moon.r+5000);
  for(let visit=0;visit<2;visit++){
    ground.update(moon,observer,visit,5);
    assert.equal(moon.mesh.geometry,cached);
    ground.clear();
    assert.equal(moon.mesh.geometry,orbital);
  }
}
