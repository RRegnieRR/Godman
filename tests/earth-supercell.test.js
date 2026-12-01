'use strict';
const assert=require('node:assert/strict');
const T=require('../vendor/three.r128.min.js');
require('../src/runtime/earth-supercell.js');
const {stormState,vortexWind}=global.GodmanSupercell;
const mature=stormState(90,.98,24),out=new T.Vector3();
assert.equal(stormState(90,.98,4).touchdown,0);
assert.equal(stormState(90,.2,24).touchdown,0);
assert.equal(stormState(15,.98,24).touchdown,0);
assert.equal(mature.touchdown,1);
assert.equal(stormState(216,.98,24).updraft,0);
vortexWind(85,0,0,mature,out);
assert.ok(out.x<0 && out.z<0 && out.y>0);
const core=Math.abs(out.z);
assert.ok(Math.abs(vortexWind(340,0,0,mature,out).z)<core);
assert.equal(vortexWind(0,2000,0,mature,out).length(),0);
assert.equal(vortexWind(1800,0,0,mature,out).length(),0);

// The upper funnel is offset 180 m from the surface vortex.
vortexWind(180,1200,0,mature,out);
assert.ok(out.y>0 && out.x===0 && out.z===0);
for(const scale of [1,10]){
  const storm=new GodmanSupercell(T,new T.Scene(),new T.Texture(),scale);
  const earth={r:6371000/scale,center:new T.Vector3(4000,5000,6000),mesh:new T.Object3D()};
  const pos=earth.center.clone().add(new T.Vector3(0,earth.r,0));
  const sun={center:new T.Vector3(0,1e10,0)},camera=new T.Camera();
  storm.observe(new T.Vector3(0,1,0),new T.Vector3(1,0,0),earth.r,100);
  storm.update(earth,pos,150,()=>0,sun);
  assert.ok(storm.mesh.visible);
  pos.x+=300/scale;
  camera.rotateY(.7);
  storm.draw(pos,camera,150);
  assert.ok(storm.mesh.position.clone().add(pos).distanceTo(storm.worldCenter)<1e-7);
  assert.ok(storm.orientation.clone().multiply(storm.puff.quaternion).angleTo(camera.quaternion)<1e-6);
  storm.update(earth,pos,450,()=>0,sun);
  assert.ok(!storm.mesh.visible && storm.wind.lengthSq()===0,'Completed observation restarted during the next weather cycle');
}
