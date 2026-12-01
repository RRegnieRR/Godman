// A travelling supercell in Earth-fixed coordinates. Lengths and winds here
// are metres and metres per second, independent of the game's world scale.
(function(g){
  const smooth=(a,b,x)=>{const t=Math.max(0,Math.min(1,(x-a)/(b-a)));return t*t*(3-2*t);};
  function stormState(age,moisture,shear){
    const updraft=smooth(0,36,age)*(1-smooth(145,215,age))*moisture;
    const rotation=updraft*smooth(8,22,shear)*smooth(15,55,age);
    return {updraft,rotation,touchdown:smooth(.38,.86,rotation)};
  }
  function vortexWind(x,y,z,state,out){
    // The condensation funnel leans downshear. Sample the wind around
    // its axis at this height, including at the cloud base.
    const level=Math.max(0,Math.min(1,y/1200));
    x-=180*level*level;
    const r=Math.hypot(x,z),core=85+Math.max(0,y)*.12;
    const envelope=(1-smooth(600,1600,r))*(1-smooth(900,1550,y));
    if(!envelope||y< -60)return out.set(0,0,0);
    const spin=state.rotation*envelope*54*Math.min(r/core,core/Math.max(r,1));
    const inward=state.updraft*envelope*15*smooth(0,core,r);
    const lift=state.updraft*envelope*23*Math.exp(-r*r/(core*core*4));
    return out.set((z*spin-x*inward)/Math.max(1,r),lift,(-x*spin-z*inward)/Math.max(1,r));
  }
  class Supercell{
    constructor(T,scene,texture,scale){
      this.scale=scale;this.T=T;
      this.origin=new T.Vector3();this.track=new T.Vector3();this.axis=new T.Vector3();
      this.worldCenter=new T.Vector3();this.center=new T.Vector3();this.wind=new T.Vector3();this.offset=new T.Vector3();
      this.orientation=new T.Quaternion();this.inverse=new T.Quaternion();
      this.axisWorld=new T.Vector3();this.up=new T.Vector3(0,1,0);this.puff=new T.Object3D();
      this.mesh=new T.InstancedMesh(new T.PlaneGeometry(),new T.MeshBasicMaterial({
        map:texture,transparent:true,depthWrite:false,side:T.DoubleSide
      }),180);
      this.mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
      this.mesh.frustumCulled=false;this.mesh.visible=false;this.mesh.renderOrder=10005;scene.add(this.mesh);
      let seed=6159;const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
      this.puffs=Array.from({length:180},(_,i)=>{
        const h=random(),angle=random()*Math.PI*2,b=random();
        if(i<115)return {h,angle,width:.65+.5*b};
        const spread=Math.sqrt(b);
        return {x:190+Math.cos(angle)*spread*1650,y:1240+350*h,z:Math.sin(angle)*spread*1000,
          width:870+700*h,height:430+260*h};
      });
      // Central Oklahoma, with a northeastward storm track.
      const lat=35.4*Math.PI/180,lon=-97.5*Math.PI/180;
      this.home=new T.Vector3(Math.cos(lat)*Math.cos(lon),Math.sin(lat),-Math.cos(lat)*Math.sin(lon));
      this.homeTrack=new T.Vector3(Math.sin(lon),0,Math.cos(lon)).negate().add(this.up).projectOnPlane(this.home).normalize();
      this.reset();
    }
    reset(){this.origin.copy(this.home);this.track.copy(this.homeTrack);this.start=-48;this.demo=false;}
    observe(normal,facing,radius,time){
      this.origin.copy(normal).addScaledVector(facing,1900/(this.scale*radius)).normalize();
      this.track.crossVectors(normal,facing).normalize();this.start=time-22;this.demo=true;
    }
    update(earth,pos,time,height,sun){
      this.wind.set(0,0,0);this.mesh.visible=false;
      if(earth.destroyed)return;
      const sinceStart=time-this.start;
      const age=this.demo?sinceStart:sinceStart%340;
      if(age<0||age>=215)return;
      this.axis.copy(this.origin).addScaledVector(this.track,(age-42)*11/(earth.r*this.scale)).normalize();
      this.worldCenter.copy(this.axis).applyQuaternion(earth.mesh.quaternion).multiplyScalar(earth.r).add(earth.center);
      this.center.copy(this.worldCenter).sub(pos);
      if(this.center.length()*this.scale>60000)return;
      const elevation=height(this.axis);
      const vertical=this.offset.copy(this.axis).applyQuaternion(earth.mesh.quaternion);
      this.worldCenter.addScaledVector(vertical,elevation);
      this.center.copy(this.worldCenter).sub(pos);
      this.orientation.setFromUnitVectors(this.up,vertical);this.inverse.copy(this.orientation).invert();
      // Each passing cell has its own low-level moisture and wind shear.
      // Weakly sheared cells produce a shallow cloud base without touchdown.
      const cycle=Math.floor((time-this.start)/340);
      const moisture=this.demo?.96:.79+.20*Math.cos(cycle*1.63);
      const shear=this.demo?24:16+9*Math.cos(cycle*2.17);
      const state=stormState(age,moisture,shear);
      const daylight=this.offset.copy(sun.center).sub(earth.center).normalize().dot(this.axisWorld.copy(this.up).applyQuaternion(this.orientation));
      this.offset.copy(this.center).negate().applyQuaternion(this.inverse).multiplyScalar(this.scale);
      vortexWind(this.offset.x,this.offset.y,this.offset.z,state,this.wind).applyQuaternion(this.orientation).divideScalar(this.scale);
      this.state=state;
      this.mesh.visible=state.updraft>.005;
      this.mesh.material.opacity=state.updraft*.72;
      this.mesh.material.color.setScalar(.10+.68*smooth(-.08,.35,daylight));
    }
    draw(pos,camera,time){
      const mesh=this.mesh,puff=this.puff,state=this.state;
      if(!mesh.visible)return;
      mesh.position.copy(this.worldCenter).sub(pos);
      mesh.quaternion.copy(this.orientation);mesh.scale.setScalar(1/this.scale);
      puff.quaternion.copy(this.inverse).multiply(camera.quaternion);
      const basis=puff.matrix.makeRotationFromQuaternion(puff.quaternion).elements;
      const matrices=mesh.instanceMatrix.array;
      for(let i=0;i<this.puffs.length;i++){
        const particle=this.puffs[i];
        let {x,y,z,width,height}=particle,depth=1;
        if(i<115){
          const level=1-(1-particle.h)*state.touchdown;
          const radius=(35+155*level*level)*width;
          const phase=particle.angle-time*(.28-.17*level);
          x=Math.cos(phase)*radius+level*level*180;y=level*1200;z=Math.sin(phase)*radius;
          width=height=depth=(90+180*level)*state.rotation;
        }
        // Every puff faces the same camera. Scale the shared rotation
        // columns directly in the instance buffer before uploading it once.
        const offset=i*16;
        for(let row=0;row<3;row++){
          matrices[offset+row]=basis[row]*width;
          matrices[offset+4+row]=basis[4+row]*height;
          matrices[offset+8+row]=basis[8+row]*depth;
        }
        matrices[offset+12]=x;matrices[offset+13]=y;matrices[offset+14]=z;matrices[offset+15]=1;
      }
      mesh.instanceMatrix.needsUpdate=true;
    }
  }
  g.GodmanSupercell=Supercell;Supercell.stormState=stormState;Supercell.vortexWind=vortexWind;
})(typeof window==='undefined'?globalThis:window);
