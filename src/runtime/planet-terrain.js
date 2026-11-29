// Body-fixed geology. Lengths below are in metres before conversion to game units.
(function(g){
  'use strict';
  const types={
    Moon:'lunar', Mercury:'scarp', Venus:'volcanic', Mars:'desert',
    Phobos:'rubble', Deimos:'rubble', Io:'caldera', Europa:'fracture',
    Ganymede:'grooved', Callisto:'basins', Enceladus:'fracture', Rhea:'basins',
    Titan:'dunes', Iapetus:'equator', Triton:'cells', Ceres:'basins',
    Pluto:'glacier', Charon:'grooved', Haumea:'ice', Makemake:'ice', Eris:'ice',
    Jupiter:'cloud', Saturn:'cloud', Uranus:'cloud', Neptune:'cloud',
    '55 Cancri e':'volcanic','51 Pegasi b':'cloud','Proxima c':'ice','Kepler-186b':'volcanic'
  };
  const smooth=t=>t*t*(3-2*t);
  const clamp=t=>Math.max(0,Math.min(1,t));
  const mix=(a,b,t)=>a+(b-a)*t;
  function hash(x,y,z,seed){
    let h=Math.imul(x,73856093)^Math.imul(y,19349663)^Math.imul(z,83492791)^seed;
    h=Math.imul(h^(h>>>16),0x7feb352d);
    h=Math.imul(h^(h>>>15),0x846ca68b);
    return ((h^(h>>>16))>>>0)/4294967296;
  }
  function noise(x,y,z,s){
    const i=Math.floor(x),j=Math.floor(y),k=Math.floor(z);
    const u=smooth(x-i),v=smooth(y-j),w=smooth(z-k);
    return mix(mix(mix(hash(i,j,k,s),hash(i+1,j,k,s),u),mix(hash(i,j+1,k,s),hash(i+1,j+1,k,s),u),v),
      mix(mix(hash(i,j,k+1,s),hash(i+1,j,k+1,s),u),mix(hash(i,j+1,k+1,s),hash(i+1,j+1,k+1,s),u),v),w)-.5;
  }
  // Compact supports keep adjacent lattice cells continuous. Intersecting
  // spherical bowls with the surface gives rims of many different sizes.
  function impacts(x,y,z,span,seed){
    x=x/span+.37;y=y/span+.21;z=z/span+.67;
    const i=Math.floor(x),j=Math.floor(y),k=Math.floor(z);
    const h=hash(i,j,k,seed),b=hash(k,i,j,seed+17);
    const dx=x-i-.5-(h-.5)*.13,dy=y-j-.5-(b-.5)*.13,dz=z-k-.5-(h*b-.25)*.1;
    const d=Math.sqrt(dx*dx+dy*dy+dz*dz)/(.31+.105*b);
    if(d>=1)return 0;
    const rim=clamp(1-Math.abs(d-.77)/.23);
    return span*(.044*smooth(rim)-.105*smooth(clamp(1-d*d/.63)));
  }
  // Project seeded impact centers onto the surface. The crater radius is
  // measured along the ground, so a grazing intersection cannot turn a
  // bowl into a mound. The compact support crosses lattice seams smoothly.
  function lunarCraters(n,r,spacing,seed){
    const x=n.x*r/spacing,y=n.y*r/spacing,z=n.z*r/spacing;
    const ix=Math.floor(x),iy=Math.floor(y),iz=Math.floor(z);
    let height=0;
    for(let k=iz;k<=iz+1;k++)for(let j=iy;j<=iy+1;j++)for(let i=ix;i<=ix+1;i++){
      const h=hash(i,j,k,seed);
      const dx=i+.24*(h-.5)-x,dy=j+.24*(hash(j,k,i,seed+7)-.5)-y,
        dz=k+.24*(hash(k,i,j,seed+13)-.5)-z;
      const radial=dx*n.x+dy*n.y+dz*n.z;
      if(Math.abs(radial)>=.40)continue;
      const radius=.16+.29*h;
      const d=Math.sqrt(Math.max(0,dx*dx+dy*dy+dz*dz-radial*radial))/radius;
      if(d>=1.32)continue;
      const bowl=-.32*(1-smooth(clamp((d-.25)/.72)));
      const rim=.084*(1-smooth(clamp(Math.abs(d-.98)/.34)));
      height+=spacing*radius*(bowl+rim)*(1-smooth(Math.abs(radial)/.40));
    }
    return height;
  }
  const giantBands={Jupiter:[19,.28,.75],Saturn:[28,.16,.52],Uranus:[10,.065,.31],Neptune:[14,.23,1.18]};
  function profile(p){
    if(p.geology?.name===p.name&&p.geology.r===p.r)return p.geology;
    let seed=2166136261;
    for(const ch of p.name)seed=Math.imul(seed^ch.charCodeAt(0),16777619);
    const data=p.archiveData||{};
    const type=p.terrainType||p.exoplanet?.type||types[p.name]||(p.props==='giant'||data.radiusEarth>1.8?'cloud':
      p.props==='ice'||data.eqTemp<220?'ice':data.eqTemp>850?'volcanic':
      p.hasOcean?'uplands':['uplands','desert','scarp','grooved'][(seed>>>0)%4]);
    // Frequency, contrast and drift of the zonal cloud bands. The archive
    // supplies no cloud maps for exoplanets, so keep their appearance seeded.
    const weather=type==='cloud'?(giantBands[p.name]||[10+17*hash(1,2,3,seed),.10+.18*hash(2,3,4,seed),.4+hash(3,4,5,seed)]):null;
    if(weather&&p.exoplanet){
      const heat=p.exoplanet.heat;
      weather[0]*=.80+.38*(1-heat);
      weather[2]*=.68+1.12*heat;
    }
    return p.geology={name:p.name,r:p.r,type,seed,weather,grainScale:.78+.49*hash(3,1,5,seed)};
  }
  // These are art-direction parameters, not measured surface compositions.
  // Use the bundled equilibrium temperature first and the simulated stellar
  // flux as a fallback. Generated slots explicitly specify solid vs giant.
  function configureExoplanet(p,luminosity,orbitAu){
    p.geology=null;p.exoplanet=null;
    const {seed,type:base}=profile(p);
    const known=p.archiveData?.eqTemp;
    const kelvin=known>0?known:255*Math.pow(luminosity/(orbitAu*orbitAu),.25);
    const roll=hash(9,3,2,seed),giant=p.terrainType==='cloud'||base==='cloud';
    const type=giant?'cloud':types[p.name]||(p.hasOcean?'uplands':
      kelvin<210?(roll<.48?'glacier':'fracture'):
      kelvin<255?(roll<.5?'grooved':'ice'):
      kelvin>790?(roll<.54?'caldera':'volcanic'):
      kelvin>385?(roll<.6?'desert':'scarp'):base);
    const heat=clamp((kelvin-170)/530);
    const gravity=Math.min(3,Math.max(.18,(p.g||9.81)/9.81));
    const scaleHeight=Math.min(54000,Math.max(3200,(giant?29000:8200)*Math.sqrt(kelvin/265)/gravity));
    const sky=giant||p.atmosphere?{
      tint:p.atmosphere||(heat>.7?0xe3aa79:0x8aafc8),
      rayleigh:giant?1.55:.45+.45*roll,mie:giant?1.3:.31+.65*heat,
      scale:scaleHeight,aerosolScale:scaleHeight*(giant?.55:.28),
      top:scaleHeight*8,haze:giant?.2+.14*heat:.045+.09*heat,
      clouds:giant||p.clouds?[{height:scaleHeight*(giant?.68:.58),coverage:giant?.65+.18*roll:.4+.18*roll,
        opacity:giant?.85:.63,scale:giant?170+105*roll:430+240*roll}]:[]
    }:null;
    p.exoplanet={type,kelvin,heat,sky,seed,frequency:1.8+3.7*roll,
      relief:Math.min(1.85,Math.max(.49,1/Math.sqrt(gravity))),
      mineral:hash(7,4,9,seed)};
    p.geology=null;
    return p.exoplanet;
  }
  function exoProvince(e,n){
    const f=e.frequency;
    return noise(n.x*f,n.y*f,n.z*f,e.seed+991)+.27*noise(n.z*f*3,n.x*f*3,n.y*f*3,e.seed+487);
  }
  function exoTint(e,n,out){
    const province=exoProvince(e,n);
    const field=smooth(clamp(.48+1.7*province));
    const frost=(e.type==='cloud'?0:1)*clamp((310-e.kelvin)/145)*smooth(clamp(Math.abs(n.y)*1.5+province-.28));
    const rusty=e.heat*.41+e.mineral*.27;
    return out.setRGB(mix(.75+field*(.25+rusty),1.34,frost),
      mix(.78+field*.33,1.40,frost),mix(.79+field*(.43-.36*rusty),1.48,frost));
  }
  // Gazetteer of Planetary Nomenclature, features 6163, 1296 and 380.
  // The footprints are catalogued. The wall terraces and peaks are synthetic.
  const lunarSites=[
    [-43.30,-11.22,85.29],[9.62,-20.08,96.07],[23.73,-47.49,39.99]
  ].map(([lat,lon,diameter])=>{
    const a=lat*Math.PI/180,b=lon*Math.PI/180;
    return {x:Math.cos(a)*Math.cos(b),y:Math.sin(a),z:-Math.cos(a)*Math.sin(b),
      radius:diameter*500};
  });
  function lunarLandmarks(p,n,unit){
    for(const site of lunarSites){
      const radius=site.radius*unit;
      const dx=n.x-site.x,dy=n.y-site.y,dz=n.z-site.z;
      const ds=(dx*dx+dy*dy+dz*dz)*(p.r/radius)**2;
      if(ds>=2.25)continue;
      const d=Math.sqrt(ds);
      const terrace=smooth(clamp((d-.51)/.18))*.38+smooth(clamp((d-.69)/.28))*.62;
      const rim=smooth(clamp(1-Math.abs(d-1)/.19));
      const peak=smooth(clamp(1-d/.24));
      return radius*(-.071*(1-terrace)+.024*rim+.040*peak+.008*smooth(clamp((1.5-d)/.5)));
    }
    return 0;
  }
  // East-positive gazetteer centres and approximate footprints. Mercury's
  // 198.02° west is converted here to the texture's east-positive longitude.
  const landmarks={};
  for(const [name,lat,lon,width] of [
    ['Mercury',31.65,161.98,1500000],['Venus',65.20,3.30,797000],
    ['Mars',18.65,226.20,610130]
  ]){
    const a=lat*Math.PI/180,b=lon*Math.PI/180;
    landmarks[name]={x:Math.cos(a)*Math.cos(b),y:Math.sin(a),z:-Math.cos(a)*Math.sin(b),radius:width/2};
  }
  function landmarkHeight(p,n,unit,spine){
    const site=landmarks[p.name];
    if(!site)return 0;
    const dx=n.x-site.x,dy=n.y-site.y,dz=n.z-site.z;
    const d2=(dx*dx+dy*dy+dz*dz)*(p.r/(unit*site.radius))**2;
    if(d2>=1.21)return 0;
    const d=Math.sqrt(d2),apron=smooth(clamp(1-d/1.1));
    if(p.name==='Mercury'){
      const rim=smooth(clamp(1-Math.abs(d-.88)/.20));
      return unit*(-2000*apron+1700*rim*(.65+.35*spine));
    }
    if(p.name==='Venus')return unit*apron*(6500+3700*spine);
    const caldera=smooth(clamp(1-d/.13));
    return unit*(21000*apron-2300*caldera);
  }
  // Long wavelengths are also sampled on the approach globe. Components are
  // limited by body size, so small moons retain their irregular overall shape.
  function regional(p,n,unit){
    const {type,seed}=profile(p);
    if(type==='cloud')return 0;
    const e=p.exoplanet;
    if(e){
      const plate=exoProvince(e,n),border=Math.exp(-((plate+.04)**2)/.005);
      const ridge=noise(n.x*29,n.y*29,n.z*29,seed+321);
      const amplitude=Math.min(p.r*.01,3300*unit)*e.relief;
      const boundary=type==='desert'||type==='fracture'?-border*.59:border*(.44+.35*ridge);
      return amplitude*(plate*.91+boundary+ridge*.12);
    }
    const amplitude=Math.min(p.r*.012,1800*unit);
    const f=Math.min(32,Math.max(4,p.r/(32000*unit)));
    const x=n.x*f,y=n.y*f,z=n.z*f;
    const mass=noise(x,y,z,seed+103);
    const spine=Math.pow(1-2*Math.abs(noise(x*1.9,y*1.9,z*1.9,seed+53)),5);
    const landmark=landmarkHeight(p,n,unit,spine);
    if(type==='lunar'||type==='scarp'||type==='basins'||type==='rubble')
      return amplitude*(mass+.4*spine+impacts(x,y,z,1.8,seed+97)*2.7)+landmark+(p.name==='Moon'?lunarLandmarks(p,n,unit):0);
    if(type==='fracture'||type==='dunes')return amplitude*(mass*.15+spine*.06);
    if(type==='volcanic'||type==='caldera')return landmark+amplitude*(mass+.9*spine);
    if(type==='glacier')return amplitude*(mass*.42+spine*smooth(clamp(3*mass+.48)));
    if(type==='equator')return amplitude*(mass+.42*spine)+Math.min(unit*6800,p.r*.012)*Math.exp(-65*Math.abs(n.y));
    return landmark+amplitude*(mass+.53*spine);
  }
  function height(p,n,unit,surface){
    if(surface)surface.tone=1;
    const {type,seed,grainScale}=profile(p);
    // Scale the landforms down on small satellites to preserve their silhouette.
    const scale=Math.min(unit,p.r/65000),r=p.r/scale;
    const x=n.x*r,y=n.y*r,z=n.z*r;
    const region=noise(x/3400,y/3400,z/3400,seed);
    const hills=noise(x/370,y/370,z/370,seed+7);
    if(type==='cloud')return scale*(region*95+hills*12);
    // Kilometre-scale provinces blend plains into broken terrain without
    // discontinuities at a longitude seam, cube face or pole.
    const province=smooth(clamp(.5+2.25*noise(x/14500,y/14500,z/14500,seed+131)));
    const rock=noise(x/36,y/36,z/36,seed+11)*4+noise(x*grainScale/7,y*grainScale/7,z*grainScale/7,seed+3)*.75;
    const ridge=Math.pow(1-Math.abs(hills*2),5);
    const stripe=(x*.58+y*.36-z*.72)/48+hills*5+region*8;
    let h=0;
    switch(type){
      case 'lunar':{
        const upland=smooth(clamp(.45+region*2.4+province*.25));
        const basins=lunarCraters(n,r,1900,seed);
        const minor=lunarCraters(n,r,260,seed+31)+lunarCraters(n,r,45,seed+71);
        h=region*(95+350*upland)+hills*(9+63*upland)+basins+minor;
        if(surface)surface.tone=.83+.25*upland+.10*Math.tanh((basins+minor)/25);
        break;
      }
      case 'glacier':{
        // Low, smooth ice fields give way to rough mountain blocks.
        const edge=smooth(clamp(region*4+.55));
        h=(region*25+hills*3)*(1-edge)+(region*590+110*ridge+hills*95)*edge;
        if(surface)surface.tone=1.12-.28*edge;
        break;
      }
      case 'cells':{
        const pits=impacts(x,y,z,170,seed+71);
        h=region*180+hills*27+ridge*25+Math.min(0,pits)*2.3;
        break;
      }
      case 'fracture':case 'grooved':case 'ice':{
        // Crossing fault families turn the smooth ice into intersecting plates.
        const crossFault=Math.abs(Math.sin((z*.012-x*.007+y*.003)+region*9));
        const fault=Math.min(Math.abs(Math.sin(stripe*.28)),crossFault+.32*(1-province));
        const walls=Math.exp(-Math.pow((fault-.14)/.09,2));
        const belt=type==='fracture'?1:type==='grooved'?.75:.35;
        const bands=p.name==='Enceladus'?.25+.75*smooth(clamp((-n.y-.25)*2)):1;
        h=region*165+hills*26+belt*bands*(walls*17-12*Math.exp(-fault*fault/.008));
        if(type==='grooved'||type==='ice')h+=impacts(x,y,z,560,seed);
        if(surface)surface.tone=1-.32*bands*belt*Math.exp(-fault*fault/.028)+walls*.08;
        if(p.name==='Enceladus')h+=(1-bands)*impacts(x,y,z,380,seed);
        break;
      }
      case 'dunes':case 'desert':
        h=region*(type==='desert'?630:125)+hills*37+12*Math.pow(.5+.5*Math.sin(stripe),2);
        if(surface)surface.tone=.96+.12*Math.sin(stripe);
        if(type==='desert'){
          h-=115*Math.pow(1-Math.abs(region*2),12);
          h+=province*54*smooth(clamp((hills+.06)*12)); // resistant mesa cap
        }else h+=province*19*Math.pow(.5+.5*Math.sin(stripe*.39+hills*3),4);
        break;
      case 'volcanic':case 'caldera':{
        const cone=clamp((region+.13)*2.4);
        const summit=type==='caldera'?690:370;
        h=cone*cone*940-summit*smooth(clamp((cone-.72)/.28))+hills*65+ridge*16;
        const flow=smooth(clamp(1-5*Math.abs(hills+.21*region)));
        h+=province*flow*(type==='caldera'?-31:24);
        if(surface)surface.tone=1-.31*flow*province+.09*cone;
        if(type==='volcanic')h+=50*smooth(clamp(hills*6+.35));
        break;
      }
      case 'uplands':{
        const valley=Math.pow(1-Math.abs(2*region),9);
        h=region*470+hills*100+ridge*78-valley*province*90;
        if(surface)surface.tone=1-.16*valley+.11*ridge;
        break;
      }
      default:{
        const highlands=smooth(clamp(region*3+.5));
        h=region*(type==='rubble'?1100:490)+hills*(28+highlands*100);
        const basin=impacts(x,y,z,1800,seed);
        const small=impacts(y,z,x,52,seed+29),medium=impacts(z,x,y,280,seed+5);
        h+=basin*(type==='basins'?1.6:1)+medium+small;
        if(surface)surface.tone=.89+.17*highlands+.25*Math.tanh(9*(basin/1800+medium/280+small/52));
        if(type==='scarp')h+=(45+80*province)*smooth(clamp(hills*12+.5));
        if(type==='rubble')h+=province*(32*ridge+impacts(x,z,y,115,seed+81));
        if(type==='equator')h+=1200*Math.exp(-Math.abs(n.y)*110);
      }
    }
    return (h*mix(.63,1.23,province)*(p.exoplanet?.relief||1)+rock*mix(.46,1.42,province))*scale;
  }
  function shape(p,n){
    if(p.name!=='Haumea'&&p.name!=='Phobos'&&p.name!=='Deimos')return p.r;
    const s=p.mesh.scale;
    return p.r/Math.hypot(n.x/s.x,n.y/s.y,n.z/s.z);
  }
  function radius(p,n,unit,deform,surface){
    let r=shape(p,n)+regional(p,n,unit)+height(p,n,unit,surface);
    for(const cr of p.craters||[]){
      const d=n.distanceTo(cr.n)*p.r;
      if(cr.pierced&&d<cr.R*.55)return -1;
      r+=deform(cr,d);
    }
    return Math.max(p.r*.002,r);
  }
  g.GodmanPlanetTerrain={profile,height,regional,radius,hash,configureExoplanet,exoTint};
})(typeof window==='undefined'?globalThis:window);
