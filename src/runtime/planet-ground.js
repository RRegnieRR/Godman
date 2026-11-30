// One graduated mesh follows the visitor. Body-local anchors keep the GPU
// vertex offsets small even when a world is millions of metres across.
(function(g){
  'use strict';
  const geology=g.GodmanPlanetTerrain;
  // Unit directions keep the same storm systems on the orbital globe and
  // the locally anchored cloud mesh, including across the map seam.
  const weatherGLSL=`
    uniform vec3 weatherBands;
    uniform float weatherTime;
    varying vec3 weatherDirection;
    float deckBrightness(vec3 n){
      float latitude=n.y;
      float shear=sin(latitude*weatherBands.x);
      float angle=weatherTime*.007*weatherBands.z*(.3+shear);
      vec2 wind=mat2(cos(angle),-sin(angle),sin(angle),cos(angle))*n.xz;
      float belt=latitude*weatherBands.x*3.14159;
      float warp=sin(dot(wind,vec2(8.,13.))+shear)+.43*sin(dot(wind,vec2(-22.,10.))-latitude*9.);
      float jets=sin(belt+warp*.9)+.32*sin(3.*belt+warp*2.);
      float storm=sin(dot(wind,vec2(17.,-6.))+6.*latitude+warp);
      float eddies=smoothstep(.50,.96,storm)*cos(warp*4.+belt);
      return 1.+weatherBands.y*(.55*jets+.35*eddies)*(1.-.65*pow(abs(latitude),5.));
    }`;
  class PlanetGround{
    constructor(T,unit,deform){
      this.T=T;this.unit=unit;this.deform=deform;
      this.direction=new T.Vector3();this.inverse=new T.Quaternion();
      this.preparedGlobes=new WeakMap();
      this.clock={value:0};this.lastDirection=new T.Vector3();this.travelDirection=new T.Vector3();
      this.vertices=[new T.Vector3(),new T.Vector3(),new T.Vector3()];

    }
    colorGlobe(body,geometry){
      const attr=geometry.attributes.position,existing=geometry.attributes.color;
      const colors=existing||new this.T.BufferAttribute(new Float32Array(attr.count*3),3);
      const n=new this.T.Vector3(),tint=new this.T.Color();
      for(let i=0;i<attr.count;i++){
        n.fromBufferAttribute(attr,i).normalize();
        geology.exoTint(body.exoplanet,n,tint);
        colors.setXYZ(i,tint.r,tint.g,tint.b);
      }
      colors.needsUpdate=true;geometry.setAttribute('color',colors);
      body.mesh.material.vertexColors=true;
    }
    configureWeather(body){
      const mat=body.mesh.material,weather=geology.profile(body).weather;
      if(body.weatherShader){
        mat.onBeforeCompile=body.weatherShader.compile;
        mat.customProgramCacheKey=body.weatherShader.key;
        body.weatherShader=null;mat.needsUpdate=true;
      }
      if(!weather)return;
      const compile=mat.onBeforeCompile,key=mat.customProgramCacheKey,baseKey=key.call(mat);
      const clock=this.clock;
      const bands={value:new this.T.Vector3(...weather)};
      body.weatherShader={compile,key};
      mat.onBeforeCompile=function(shader,renderer){
        compile.call(this,shader,renderer);
        shader.uniforms.weatherBands=bands;shader.uniforms.weatherTime=clock;
        shader.vertexShader=shader.vertexShader.replace('#include <common>','#include <common>\nvarying vec3 weatherDirection;')
          .replace('#include <begin_vertex>','#include <begin_vertex>\nweatherDirection=normalize(position);');
        shader.fragmentShader=shader.fragmentShader.replace('#include <common>','#include <common>\n'+weatherGLSL)
          .replace('#include <color_fragment>','#include <color_fragment>\ndiffuseColor.rgb*=deckBrightness(normalize(weatherDirection));');
      };
      mat.customProgramCacheKey=()=>baseKey+'-giant-bands-v1';mat.needsUpdate=true;
    }
    clear(){
      this.pending=null;
      this.regionalJob=null;this.sampleTime=null;this.fastFlight=false;
      if(this.mesh){
        this.mesh.parent.remove(this.mesh);
        this.mesh.geometry.dispose();
        this.body.mesh.material.stencilWrite=false;this.body.mesh.castShadow=this.globeCastShadow;
      }
      if(this.originalGlobe){
        // Keep an edited globe if an impact changed it during this visit.
        // Otherwise return to the cheaper orbital mesh and free the near LOD.
        if(this.body._baseTerrainPositions){this.preparedGlobes.delete(this.body);this.originalGlobe.dispose();}
        else{
          if(this.preparedGlobes.get(this.body)!==this.body.mesh.geometry)this.body.mesh.geometry.dispose();
          this.body.mesh.geometry=this.originalGlobe;
        }
        this.originalGlobe=null;
      }
      this.mesh=null;this.body=null;this.image=null;this.pixels=null;
    }
    // Intersect the two rendered triangles under a radial ray. Projecting onto
    // the construction plane identifies the cell even on an elongated moon.
    contact(body,n){
      if(this.body!==body||!this.mesh)return null;
      const patch=this.mesh.userData;
      if(patch.version!==(body.terrainRevision||0)||patch.name!==body.name)return null;
      const dot=n.dot(patch.gridNormal);
      if(dot<=0)return null;
      const u=body.r*n.dot(patch.east)/dot,v=body.r*n.dot(patch.north)/dot;
      if(Math.max(Math.abs(u),Math.abs(v))>patch.extent*.45)return null;
      function cell(axes,value){
        let lo=0,hi=axes.length-1;
        while(hi-lo>1){
          const mid=(lo+hi)>>1;
          if(value<axes[mid])hi=mid;else lo=mid;
        }
        return lo;
      }
      const axes=patch.axes,rows=patch.rows;
      const x=cell(axes,u),y=cell(rows,v),w=axes.length,i=y*w+x;
      const tx=(u-axes[x])/(axes[x+1]-axes[x]),ty=(v-rows[y])/(rows[y+1]-rows[y]);
      const attr=this.mesh.geometry.attributes.position,[a,b,c]=this.vertices;
      a.fromBufferAttribute(attr,i);
      b.fromBufferAttribute(attr,i+w+1).sub(a);
      c.fromBufferAttribute(attr,tx>=ty?i+1:i+w).sub(a);
      // The two projected triangles share the diagonal tx=ty. Intersect
      // their plane directly, including rays exactly on an edge or vertex.
      b.cross(c);
      const cosine=b.dot(n);
      return Math.abs(cosine)>1e-15?b.dot(a.add(patch.anchor))/cosine:null;
    }
    createMaterial(){
      const T=this.T,size=256,data=new Uint8Array(size*size*4);
      for(let y=0;y<size;y++)for(let x=0;x<size;x++){
        const grain=geology.hash(x,y,0,53);
        const ix=x>>3,iy=y>>3,tx=(1-Math.cos(Math.PI*(x%8)/8))*.5,ty=(1-Math.cos(Math.PI*(y%8)/8))*.5;
        const sample=(dx,dy)=>geology.hash((ix+dx)%32,(iy+dy)%32,1,61);
        const clast=(sample(0,0)*(1-tx)+sample(1,0)*tx)*(1-ty)+(sample(0,1)*(1-tx)+sample(1,1)*tx)*ty;
        const value=110+Math.floor(95*grain+44*clast);
        const i=(y*size+x)*4;data[i]=value;
        const ripple=.5+.5*Math.sin(2*Math.PI*(12*x/size+3*y/size)+2.4*clast);
        const vein=Math.max(0,1-Math.abs(clast-.48)*12);
        data[i+1]=Math.round(104+85*ripple+42*grain);
        data[i+2]=Math.round(131+77*clast+37*vein);
        data[i+3]=255;
      }
      const grit=new T.DataTexture(data,size,size,T.RGBAFormat);
      grit.wrapS=grit.wrapT=T.RepeatWrapping;grit.generateMipmaps=true;
      grit.minFilter=T.LinearMipMapLinearFilter;grit.magFilter=T.LinearFilter;grit.needsUpdate=true;
      const mat=new T.MeshStandardMaterial({vertexColors:true,roughness:1});
      this.weatherBands={value:new T.Vector3()};this.weatherAnchor={value:new T.Vector3()};
      this.grainChannels={value:new T.Vector3(1,0,0)};
      this.phase={value:new T.Vector3()};this.cloud={value:0};this.grainStrength={value:1};
      mat.onBeforeCompile=shader=>{
        Object.assign(shader.uniforms,{groundGrain:{value:grit},groundPhase:this.phase,
          weatherBands:this.weatherBands,weatherTime:this.clock,weatherAnchor:this.weatherAnchor,grainChannels:this.grainChannels,cloudDeck:this.cloud,groundGrainStrength:this.grainStrength,groundTime:this.clock});
        shader.vertexShader=shader.vertexShader.replace('#include <common>','#include <common>\nvarying vec3 groundPoint,groundWeights; uniform vec3 groundPhase,weatherAnchor; varying vec3 weatherDirection;')
          .replace('#include <begin_vertex>','#include <begin_vertex>\nweatherDirection=normalize(weatherAnchor+position); groundPoint=position+groundPhase; groundWeights=pow(abs(normal),vec3(3.));');
        shader.fragmentShader=shader.fragmentShader.replace('#include <common>',
          '#include <common>\nvarying vec3 groundPoint,groundWeights; uniform sampler2D groundGrain; uniform vec3 grainChannels; uniform float cloudDeck,groundTime,groundGrainStrength;\n'+weatherGLSL)
          .replace('#include <color_fragment>',`#include <color_fragment>
            vec3 q=groundPoint/8.;
            float a=dot(texture2D(groundGrain,q.xy).rgb,grainChannels);
            float b=dot(texture2D(groundGrain,q.yz).rgb,grainChannels);
            float c=dot(texture2D(groundGrain,q.zx).rgb,grainChannels);
            vec3 weights=groundWeights/max(.001,dot(groundWeights,vec3(1.)));
            float mineral=dot(vec3(b,c,a),weights);
            mineral=.78*mineral+.22*texture2D(groundGrain,4.*(q.xy+q.z*vec2(.5,.75))).r;
            float cloud=.5+.5*sin(q.y*.1840777+2.*sin(q.x*.0245437+q.z*.0368155+groundTime*.15)+groundTime*.21);
            if(cloudDeck>.5)diffuseColor.rgb*=(.94+.12*cloud)*deckBrightness(normalize(weatherDirection));
            else diffuseColor.rgb*=1.+(mineral-.72)*groundGrainStrength;`)
          .replace('#include <normal_fragment_maps>',`#include <normal_fragment_maps>
            vec3 dx=dFdx(-vViewPosition),dy=dFdy(-vViewPosition);
            vec3 across=cross(dy,normal),along=cross(normal,dx);
            float terrainArea=dot(dx,across);
            float microHeight=.035*mineral*groundGrainStrength*(1.-cloudDeck);
            float grainVisibility=1.-smoothstep(.035,.19,max(length(dx),length(dy)));
            vec3 slope=(dFdx(microHeight)*across+dFdy(microHeight)*along)*sign(terrainArea);
            normal=normalize(max(abs(terrainArea),1.e-8)*normal-grainVisibility*slope);`);
      };
      mat.stencilWrite=true;mat.stencilRef=2;mat.stencilWriteMask=2;
      mat.stencilZPass=T.ReplaceStencilOp;
      this.material=mat;
    }
    *build(body,normal,extent,half,gridNormal){
      const T=this.T,unit=this.unit,model=body.mesh,geo=model.geometry;
      const east=new T.Vector3(0,1,0);
      if(Math.abs(gridNormal.y)>.96)east.set(1,0,0);
      east.cross(gridNormal).normalize();
      const north=new T.Vector3().crossVectors(gridNormal,east),dir=new T.Vector3();
      const planeOrigin=gridNormal.clone().multiplyScalar(body.r);
      const anchor=gridNormal.clone().multiplyScalar(geology.radius(body,gridNormal,unit,this.deform)),point=new T.Vector3();
      // Refine fixed intervals of the same tangent plane. Walking changes
      // which intervals split, but never translates existing ground samples.
      const projection=body.r/normal.dot(gridNormal);
      function axis(projected){
        const focus=Math.round(projected);
        const result=[-extent],walking=half>=40;
        const spacing=walking?.5:12,neighbors=walking?5:3;
        function split(lo,hi){
          const span=hi-lo;
          if(span>spacing&&Math.max(lo-focus,focus-hi)<span*neighbors){
            const mid=(lo+hi)*.5;
            split(lo,mid);split(mid,hi);
          }else result.push(hi);
        }
        split(-extent,extent);
        return result;
      }
      const axes=axis(projection*normal.dot(east)),rows=axis(projection*normal.dot(north));
      const width=axes.length,height=rows.length,count=width*height;
      const positions=new Float32Array(count*3),colors=new Float32Array(count*3);
      const indices=new (count>65535?Uint32Array:Uint16Array)((width-1)*(height-1)*6);
      const tex=body.tex?.image;
      if(this.image!==tex){
        this.image=tex;this.pixels=null;
        if(tex?.getContext){
          try{this.pixels=tex.getContext('2d').getImageData(0,0,tex.width,tex.height);}catch(e){}
        }
      }
      const channels=['r','g','b'],surface={tone:1};
      const pixels=this.pixels,palette=new T.Color(body.propColor||0x999995);
      const color=new T.Color(),exoTint=new T.Color(),scale=model.scale;
      const a=new T.Vector3(),b=new T.Vector3(),c=new T.Vector3(),hit=new T.Vector3();
      const ray=new T.Ray(new T.Vector3(),new T.Vector3()),attr=geo.attributes.position;
      const {widthSegments:w,heightSegments:h}=geo.parameters;
      function globeRadius(){
        ray.direction.copy(dir).divide(scale).normalize();
        const u=(Math.atan2(ray.direction.z,-ray.direction.x)/(2*Math.PI)+1)%1;
        const v=Math.acos(Math.min(1,Math.max(-1,ray.direction.y)))/Math.PI;
        const col=Math.floor(u*w),row=Math.min(h-1,Math.floor(v*h));
        for(const j of [row,row-1,row+1]){
          if(j<0||j>=h)continue;
          const i=j*(w+1)+col;
          a.fromBufferAttribute(attr,i);b.fromBufferAttribute(attr,i+w+2);
          for(const other of [i+1,i+w+1]){
            c.fromBufferAttribute(attr,other);
            if(ray.intersectTriangle(a,b,c,false,hit))return hit.multiply(scale).length();
          }
        }
        return body.r;
      }
      for(let y=0;y<height;y++){
        for(let x=0;x<width;x++){
          const i=y*width+x;
          dir.copy(planeOrigin).addScaledVector(east,axes[x]).addScaledVector(north,rows[y]).normalize();
          let r=geology.radius(body,dir,unit,this.deform,surface);
          const edge=Math.max(Math.abs(axes[x]),Math.abs(rows[y]))/extent;
          if(edge>.55){
            const t=T.MathUtils.smoothstep(edge,.55,1);
            r=T.MathUtils.lerp(r,globeRadius()-.03,t);
          }
          point.copy(dir).multiplyScalar(r).sub(anchor);
          point.toArray(positions,i*3);
          if(pixels){
            // The texture is wrapped on the sphere before the model is stretched.
            point.copy(dir).divide(scale).normalize();
            const u=(Math.atan2(point.z,-point.x)/(2*Math.PI)+1)%1;
            const v=Math.acos(Math.max(-1,Math.min(1,point.y)))/Math.PI;
            const fx=u*tex.width-.5,fy=Math.max(0,Math.min(tex.height-1,v*tex.height-.5));
            const ix=Math.floor(fx),iy=Math.floor(fy),tx=fx-ix,ty=fy-iy;
            const left=(ix+tex.width)%tex.width,right=(left+1)%tex.width;
            const top=iy*tex.width,bottom=Math.min(tex.height-1,iy+1)*tex.width;
            const d=pixels.data;
            for(let k=0;k<3;k++){
              const lo=d[(top+left)*4+k]*(1-tx)+d[(top+right)*4+k]*tx;
              const hi=d[(bottom+left)*4+k]*(1-tx)+d[(bottom+right)*4+k]*tx;
              color[channels[k]]=(lo*(1-ty)+hi*ty)/255;
            }
            color.convertSRGBToLinear();
          }else color.copy(palette).convertSRGBToLinear();
          if(body.exoplanet)color.multiply(geology.exoTint(body.exoplanet,dir,exoTint));
          const variation=1+.14*Math.tanh((r-body.r)/Math.max(1,unit*170))*(1-edge);
          color.multiply(model.material.color).multiplyScalar(variation*T.MathUtils.lerp(surface.tone,1,T.MathUtils.smoothstep(edge,.55,1))).toArray(colors,i*3);
          if(x+1<width&&y+1<height){
            const j=(y*(width-1)+x)*6;
            indices[j]=i;indices[j+1]=i+1;indices[j+2]=i+width+1;
            indices[j+3]=i;indices[j+4]=i+width+1;indices[j+5]=i+width;
          }
        }
        yield;
      }
      const geometry=new T.BufferGeometry();
      geometry.setAttribute('position',new T.BufferAttribute(positions,3));
      geometry.setAttribute('color',new T.BufferAttribute(colors,3));
      geometry.setIndex(new T.BufferAttribute(indices,1));geometry.computeVertexNormals();geometry.computeBoundingSphere();
      return {geometry,anchor,axes,rows,east,north,normal,gridNormal};
    }
    *buildGlobe(body,source){
      const T=this.T,geometry=new T.SphereGeometry(source.parameters.radius,body.name==='Moon'?384:192,body.name==='Moon'?256:128);
      const attr=geometry.attributes.position,dir=new T.Vector3(),point=new T.Vector3();
      const colors=body.exoplanet?new T.BufferAttribute(new Float32Array(attr.count*3),3):null,tint=new T.Color();
      if(colors)geometry.setAttribute('color',colors);
      for(let i=0;i<attr.count;i++){
        point.fromBufferAttribute(attr,i);
        dir.copy(point).multiply(body.mesh.scale);
        const length=dir.length();
        dir.divideScalar(length);
        if(colors){
          geology.exoTint(body.exoplanet,dir,tint);
          colors.setXYZ(i,tint.r,tint.g,tint.b);
        }
        point.multiplyScalar(1+geology.regional(body,dir,this.unit)/length);
        attr.setXYZ(i,point.x,point.y,point.z);
        if(i%386===385)yield;
      }
      geometry.computeVertexNormals();geometry.computeBoundingSphere();
      return geometry;
    }
    update(body,pos,time,range){
      this.clock.value=time;
      if(this.body!==body||this.bodyName!==body?.name){this.clear();this.body=body;this.bodyName=body?.name;}
      if(!body)return;
      const n=this.direction.copy(pos).sub(body.center);
      const distance=n.length();
      n.divideScalar(distance||1).applyQuaternion(this.inverse.copy(body.mesh.quaternion).invert());
      // Measure lateral travel in the rotating body frame. Radial descent
      // alone does not move the fine mesh out from under the astronaut.
      const dt=time-this.sampleTime;
      this.travelDirection.set(0,0,0);
      if(this.sampleTime!==null&&dt>0&&dt<1){
        this.travelDirection.copy(n).sub(this.lastDirection).divideScalar(dt);
        const speed=this.travelDirection.length()*body.r;
        this.fastFlight=speed>(this.fastFlight?100:200);
      }
      this.lastDirection.copy(n);this.sampleTime=time;
      const radius=geology.radius(body,n,this.unit,this.deform);
      const altitudeAboveSurface=Math.abs(distance-radius);
      if(altitudeAboveSurface>Math.max(body.r*.28,18000*this.unit+500)){
        this.clear();return;
      }
      // Build local triangles during approach. An immediate ground spawn
      // needs contact in this frame, but flight never waits for a full build.
      const deadline=!this.mesh&&!this.fastFlight&&altitudeAboveSurface<120?Infinity:performance.now()+2;
      const withinPatch=altitudeAboveSurface<=Math.min(body.r*.4,18000*this.unit)+500;
      if(!this.originalGlobe&&!body._baseTerrainPositions){
        const prepared=this.preparedGlobes.get(body);
        if(prepared){
          this.originalGlobe=body.mesh.geometry;
          body.mesh.geometry=prepared;
        }else{
          if(!this.regionalJob)this.regionalJob=this.buildGlobe(body,body.mesh.geometry);
          let step;
          do{step=this.regionalJob.next();}while(!step.done&&performance.now()<deadline);
          if(step.done){
            this.originalGlobe=body.mesh.geometry;body.mesh.geometry=step.value;
            this.regionalJob=null;this.pending=null;
          }
        }
      }
      if(!withinPatch){
        if(this.mesh){
          this.mesh.parent.remove(this.mesh);this.mesh.geometry.dispose();this.mesh=null;
          body.mesh.material.stencilWrite=false;body.mesh.castShadow=this.globeCastShadow;
        }
        this.pending=null;return;
      }
      if(performance.now()>=deadline)return;
      if(!this.material)this.createMaterial();
      const extent=Math.min(body.r*.72,Math.max(3600,range*9000*this.unit));
      const altitude=Math.max(0,distance-radius);
      const cruising=this.fastFlight&&(altitude>35||this.travelDirection.length()*body.r>430);
      const half=cruising?22+range:40+range*2;
      const tolerance=Math.max(cruising?extent*.12:6,Math.min(extent*.13,altitude*.12));
      const version=body.terrainRevision||0;
      const current=this.mesh?.userData;
      const valid=state=>state&&state.name===body.name&&state.version===version&&state.extent===extent&&state.image===body.tex?.image&&state.globe===body.mesh.geometry&&state.half===half;
      // Center the next flight mesh a short distance along the ground track.
      // Bound the lead so an abrupt turn still has a complete surface below it.
      const focus=this.travelDirection;
      if(cruising)focus.multiplyScalar(.20).clampLength(0,extent*.16/body.r);
      else focus.set(0,0,0);
      focus.add(n).normalize();
      if(valid(current)&&current.normal.distanceTo(focus)*body.r<tolerance&&!this.pending)return;
      if(!valid(this.pending)||this.pending.normal.distanceTo(n)*body.r>extent*.45){
        const normal=focus.clone();
        const gridNormal=current&&current.name===body.name&&current.gridNormal.distanceTo(n)*body.r<extent*.22
          ?current.gridNormal:normal;
        this.pending={name:body.name,extent,version,normal,half,globe:body.mesh.geometry,image:body.tex?.image,job:this.build(body,normal,extent,half,gridNormal)};
      }
      const task=this.pending;
      let step;
      do{step=task.job.next();}while(!step.done&&performance.now()<deadline);
      if(!step.done)return;
      this.pending=null;
      if(task.normal.distanceTo(n)*body.r>extent*.5){step.value.geometry.dispose();return;}
      const {geometry,anchor}=step.value;
      if(this.mesh){this.mesh.geometry.dispose();this.mesh.geometry=geometry;}
      else{
        this.globeCastShadow=body.mesh.castShadow;body.mesh.castShadow=false;
        this.mesh=new this.T.Mesh(geometry,this.material);this.mesh.renderOrder=-30;
        this.mesh.receiveShadow=true;body.mesh.add(this.mesh);
      }
      this.mesh.userData={...step.value,name:body.name,version,extent,half,image:task.image,globe:task.globe};
      this.mesh.position.copy(anchor).divide(body.mesh.scale);
      this.mesh.scale.set(1,1,1).divide(body.mesh.scale);
      this.phase.value.set(anchor.x%8192,anchor.y%8192,anchor.z%8192);
      const {type,weather}=geology.profile(body);
      this.weatherAnchor.value.copy(anchor);
      if(weather)this.weatherBands.value.fromArray(weather);
      const sand=type==='dunes'||type==='desert',ice=['fracture','grooved','ice','cells','glacier'].includes(type);
      this.grainChannels.value.set(sand?.18:ice?.28:1,sand?.82:0,ice?.72:0);
      this.material.roughness=ice?.60:sand?.94:.89;
      this.cloud.value=type==='cloud'?1:0;
      this.grainStrength.value=['ice','fracture','glacier','dunes'].includes(type)?.48:1.05;
      this.material.side=this.cloud.value?this.T.DoubleSide:this.T.FrontSide;
      const mat=body.mesh.material;
      mat.stencilWrite=true;mat.stencilRef=2;mat.stencilFuncMask=2;
      mat.stencilFunc=this.T.NotEqualStencilFunc;mat.stencilWriteMask=0xff;
      return true;
    }
  }
  g.GodmanPlanetGround=PlanetGround;
})(typeof window==='undefined'?globalThis:window);
