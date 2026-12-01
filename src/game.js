(function () {
  'use strict';
  addEventListener('error', function (ev) {
    const el = document.getElementById('toast');
    if (el) { el.textContent = 'Error: ' + ev.message; el.style.opacity = 1; }
  });

  // ---------- Loading screen ----------
  const loaderEl = document.getElementById('loader');
  const loadBar = document.getElementById('loadBar');
  const loadText = document.getElementById('loadText');
  const loadRetry=document.getElementById('loadRetry');
  let loaderHidden=false,earthLoadFailed=false;
  loadRetry.addEventListener('click',()=>location.reload());
  function hideLoader(){
    if(loaderHidden)return;
    loaderHidden=true;
    loadRetry.hidden=true;
    loadBar.style.width='100%';
    loaderEl.style.opacity=0;
    setTimeout(()=>{
      loaderEl.style.display='none';
      document.getElementById('overlay').inert=false;
    },350);
  }
  function failEarthLoad(){
    earthLoadFailed=true;
    loadText.textContent='Earth’s elevation data could not load.';
    loadRetry.hidden=false;
  }

  const CONFIG=window.GODMAN_CONFIG;
  const scaleControl=document.getElementById('setWorldScale');
  const worldUrl=new URL(location.href);
  let storedScale;
  try{storedScale=localStorage.getItem('godman_world_scale');}catch(e){}
  const requestedScale=worldUrl.searchParams.get('scale');
  const scalePreference=['1','10'].includes(requestedScale)?requestedScale:storedScale;
  const metersPerUnit=scalePreference==='1'?1:10;
  // Catalog distances were authored at 1:10. Local character units stay in metres.
  const worldFactor=10/metersPerUnit;
  const worldSize=legacySize=>legacySize*worldFactor;
  const worldMeters=meters=>meters/metersPerUnit;
  // Keep the first hop and each doubling while clearing the deeper 1:1 atmosphere.
  const jumpStages=metersPerUnit===1?19:16;
  scaleControl.value=String(metersPerUnit);
  document.getElementById('infoWorldScale').textContent='1:'+metersPerUnit;
  document.getElementById('infoChargeStages').textContent=String(jumpStages);
  scaleControl.addEventListener('change',()=>{
    const value=scaleControl.value;
    try{localStorage.setItem('godman_world_scale',value);}catch(e){}
    worldUrl.searchParams.set('scale',value);
    location.replace(worldUrl.href);
  });
  const terrainRangeControl=document.getElementById('setTerrainRange');
  const fullScaleTerrain=metersPerUnit===1;
  const earthTileSize=fullScaleTerrain?1440:480;
  const walkingTerrainRadius=radius=>fullScaleTerrain&&radius>5?10+(radius-5):2*radius;
  let terrainRadiusPreference=fullScaleTerrain?CONFIG.terrain.maxRadius:CONFIG.terrain.defaultRadius;
  try{
    const savedTerrainRadius=parseInt(localStorage.getItem('godman_terrain_radius'),10);
    if(Number.isFinite(savedTerrainRadius))terrainRadiusPreference=Math.max(CONFIG.terrain.minRadius,Math.min(CONFIG.terrain.maxRadius,savedTerrainRadius));
  }catch(e){}
  terrainRangeControl.value=String(terrainRadiusPreference);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x01040b);
  const surfaceAtmosphere=new window.GodmanSurfaceAtmosphere(THREE,scene,{
    ...CONFIG.atmosphere,
    surfaceFogDensity:CONFIG.atmosphere.surfaceFogDensity/worldFactor,
    mountainFogDensity:CONFIG.atmosphere.mountainFogDensity/worldFactor
  });
  const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.5, worldSize(1e23));
  const renderer = new THREE.WebGLRenderer({
    antialias:true,logarithmicDepthBuffer:true,powerPreference:'high-performance',stencil:true
  });
  renderer.setSize(innerWidth, innerHeight);
  renderer.setPixelRatio(Math.min(devicePixelRatio,CONFIG.renderer.maxPixelRatio));
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.dithering = true;
  const planetarySky=new window.GodmanPlanetarySky(THREE,scene,renderer.capabilities.isWebGL2||renderer.extensions.has('EXT_frag_depth'),metersPerUnit);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  document.body.appendChild(renderer.domElement);

  // cinematic bloom + style — loaded in the background, game starts immediately
  let composer = null, useBloom = false, bloomPass = null, stylePass = null;
  // The old off-screen composer caused terrain shimmer and downloaded six
  // scripts that the final renderer never used. Direct rendering is cleaner
  // and leaves substantially more GPU time for terrain and water detail.

  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
    redrawPausedScene=true;
    if (composer) composer.setSize(innerWidth, innerHeight);
    if (stylePass) stylePass.uniforms.resolution.value.set(innerWidth, innerHeight);
  });

  const renderObjs = [];
  const reliefNormalCache = new WeakMap();
  let pendingRelief=null;
  const labels = [];
  const glows = [];
  const orbitGuides = [];
  let universeAnnotationsHidden = false;
  function track(o, w) { renderObjs.push({ o: o, w: w }); scene.add(o); }

  const ambient = new THREE.AmbientLight(0x202735, 0.12);
  scene.add(ambient);
  const skyLight = new THREE.HemisphereLight(0xa9d2ff,0x40352c,0.08);
  scene.add(skyLight);
  const shoulderFlashlight=new window.GodmanShoulderFlashlight(THREE,scene);
  const headlamp=shoulderFlashlight.light;
  const boomLight = new THREE.PointLight(0xffaa55, 0, 0, 2);
  scene.add(boomLight);
  let boomAge = 99, boomDur = 1, boomW = new THREE.Vector3();

  // ---------- Starfield ----------
  const starMats = [];
  const starLayers = [];
  // The old implementation placed stars on several spherical shells hundreds
  // of thousands of light-years away. From inside, those shells looked like a
  // dotted end wall. The navigable Milky Way below now supplies the sky instead;
  // beyond its disk there is simply progressively emptier intergalactic space.

  function V3n(x, y, z) { return new THREE.Vector3(x, y, z); }
  function softSprite(color1, color2) {
    const c = document.createElement('canvas'); c.width = 256; c.height = 256;
    const x = c.getContext('2d');
    const g = x.createRadialGradient(128, 128, 8, 128, 128, 128);
    g.addColorStop(0, color1); g.addColorStop(0.5, color2); g.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = g; x.fillRect(0, 0, 256, 256);
    return new THREE.CanvasTexture(c);
  }

  // ---------- Procedural textures ----------
  function canvasTex(draw, w, h) {
    const c = document.createElement('canvas');
    c.width = w || 1024; c.height = h || 512;
    draw(c.getContext('2d'), c.width, c.height);
    const t = new THREE.CanvasTexture(c);
    t.wrapS = THREE.RepeatWrapping;
    t.encoding = THREE.sRGBEncoding;
    t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    return t;
  }
  // procedural normal map from a texture's luminance (real surface relief)
  function normalFromCanvas(srcCanvas, strength) {
    const w = srcCanvas.width, h = srcCanvas.height;
    const sd = srcCanvas.getContext('2d').getImageData(0, 0, w, h).data;
    const out = document.createElement('canvas'); out.width = w; out.height = h;
    const ox = out.getContext('2d');
    const od = ox.createImageData(w, h);
    function lum(px, py) {
      const i = (((py + h) % h) * w + ((px + w) % w)) * 4;
      return sd[i] * 0.3 + sd[i + 1] * 0.59 + sd[i + 2] * 0.11;
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dx = (lum(x - 1, y) - lum(x + 1, y)) * strength * 0.01;
        const dy = (lum(x, y - 1) - lum(x, y + 1)) * strength * 0.01;
        const il = 1 / Math.sqrt(dx * dx + dy * dy + 1);
        const i = (y * w + x) * 4;
        od.data[i] = (dx * il * 0.5 + 0.5) * 255;
        od.data[i + 1] = (dy * il * 0.5 + 0.5) * 255;
        od.data[i + 2] = il * 255;
        od.data[i + 3] = 255;
      }
    }
    ox.putImageData(od, 0, 0);
    const t = new THREE.CanvasTexture(out);
    t.wrapS = THREE.RepeatWrapping;
    return t;
  }
  // procedural night-side city lights, clustered on land
  function nightLights(srcCanvas) {
    const w = srcCanvas.width, h = srcCanvas.height;
    const sd = srcCanvas.getContext('2d').getImageData(0, 0, w, h).data;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d');
    x.fillStyle = '#000'; x.fillRect(0, 0, w, h);
    function isLand(px, py) {
      if (px < 0 || px >= w || py < 0 || py >= h) return false;
      const i = ((py | 0) * w + (px | 0)) * 4;
      return sd[i + 1] > sd[i + 2] + 8 || (sd[i] > 120 && sd[i] > sd[i + 2] + 25);
    }
    let placed = 0, guard = 0;
    while (placed < 90 && guard++ < 5000) {
      const cx = Math.random() * w, cy = h * 0.18 + Math.random() * h * 0.64;
      if (!isLand(cx, cy)) continue;
      placed++;
      const n = 30 + Math.random() * 90;
      for (let i = 0; i < n; i++) {
        const px = cx + (Math.random() - 0.5) * w * 0.045;
        const py = cy + (Math.random() - 0.5) * h * 0.04;
        if (!isLand(px, py)) continue;
        x.fillStyle = Math.random() > 0.3 ? '#ffd9a0' : '#ffeecc';
        x.globalAlpha = 0.35 + Math.random() * 0.6;
        const s = Math.random() * 1.8 + 0.6;
        x.fillRect(px, py, s, s);
      }
    }
    x.globalAlpha = 1;
    const t = new THREE.CanvasTexture(c);
    t.wrapS = THREE.RepeatWrapping;
    return t;
  }
  function blob(x, cx, cy, size, color, alpha) {
    x.fillStyle = color;
    let px = cx, py = cy;
    for (let i = 0; i < 22; i++) {
      x.globalAlpha = alpha * (0.5 + Math.random() * 0.5);
      const r = size * (0.25 + Math.random() * 0.75);
      x.beginPath(); x.arc(px, py, r, 0, Math.PI * 2); x.fill();
      px += (Math.random() - 0.5) * size * 1.6;
      py += (Math.random() - 0.5) * size * 0.9;
    }
    x.globalAlpha = 1;
  }
  function detailPass(x, w, h, strength) {
    const s0 = strength || 1;
    for (let i = 0; i < 2400 * s0; i++) {
      x.globalAlpha = 0.04;
      x.fillStyle = Math.random() > 0.5 ? '#000' : '#fff';
      const s = 1 + Math.random() * 3;
      x.fillRect(Math.random() * w, Math.random() * h, s, s);
    }
    for (let i = 0; i < 9; i++) {
      x.globalAlpha = 0.055;
      x.fillStyle = Math.random() > 0.5 ? '#000' : '#fff';
      x.beginPath();
      x.ellipse(Math.random() * w, Math.random() * h, w * (0.06 + Math.random() * 0.18), h * (0.08 + Math.random() * 0.2), Math.random() * 3, 0, Math.PI * 2);
      x.fill();
    }
    const gT = x.createLinearGradient(0, 0, 0, h * 0.1);
    gT.addColorStop(0, 'rgba(0,0,0,0.22)'); gT.addColorStop(1, 'rgba(0,0,0,0)');
    x.globalAlpha = 1; x.fillStyle = gT; x.fillRect(0, 0, w, h * 0.1);
    const gB = x.createLinearGradient(0, h * 0.9, 0, h);
    gB.addColorStop(0, 'rgba(0,0,0,0)'); gB.addColorStop(1, 'rgba(0,0,0,0.22)');
    x.fillStyle = gB; x.fillRect(0, h * 0.9, w, h * 0.1);
    x.globalAlpha = 1;
  }
  function craterAt(x, cx, cy, r, dark, light, rays) {
    x.globalAlpha = 0.5; x.fillStyle = dark;
    x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2); x.fill();
    x.globalAlpha = 0.55; x.fillStyle = light;
    x.beginPath(); x.arc(cx - r * 0.22, cy - r * 0.22, r * 0.55, 0, Math.PI * 2); x.fill();
    x.globalAlpha = 0.35; x.strokeStyle = light; x.lineWidth = Math.max(1, r * 0.12);
    x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2); x.stroke();
    if (rays) {
      x.globalAlpha = 0.12; x.strokeStyle = light; x.lineWidth = 1.5;
      for (let i = 0; i < 8; i++) {
        const a = Math.random() * Math.PI * 2, L = r * (2 + Math.random() * 4);
        x.beginPath(); x.moveTo(cx, cy);
        x.lineTo(cx + Math.cos(a) * L, cy + Math.sin(a) * L);
        x.stroke();
      }
    }
    x.globalAlpha = 1;
  }
  function rocky(base, spots, n, capColor, blobSize) {
    return canvasTex((x, w, h) => {
      x.fillStyle = base; x.fillRect(0, 0, w, h);
      const bs = blobSize || 26;
      for (let i = 0; i < n; i++) blob(x, Math.random() * w, Math.random() * h, bs * 2.2, spots[(Math.random() * spots.length) | 0], 0.22);
      for (let i = 0; i < n * 1.6; i++) blob(x, Math.random() * w, Math.random() * h, bs, spots[(Math.random() * spots.length) | 0], 0.3);
      for (let i = 0; i < n * 2.5; i++) blob(x, Math.random() * w, Math.random() * h, bs * 0.4, spots[(Math.random() * spots.length) | 0], 0.35);
      x.globalAlpha = 0.16; x.strokeStyle = '#000'; x.lineWidth = 1.6;
      for (let i = 0; i < 26; i++) {
        let px = Math.random() * w, py = Math.random() * h;
        x.beginPath(); x.moveTo(px, py);
        for (let s = 0; s < 14; s++) { px += (Math.random() - 0.5) * 70; py += (Math.random() - 0.5) * 26; x.lineTo(px, py); }
        x.stroke();
      }
      x.globalAlpha = 1;
      for (let i = 0; i < 26; i++) craterAt(x, Math.random() * w, Math.random() * h, 3 + Math.random() * 12, 'rgba(0,0,0,0.7)', 'rgba(255,255,255,0.55)', false);
      if (capColor) {
        x.globalAlpha = 0.95; x.fillStyle = capColor;
        x.beginPath(); x.ellipse(w/2, 0, w/1.5, h*0.055, 0, 0, Math.PI*2); x.fill();
        x.beginPath(); x.ellipse(w/2, h, w/1.5, h*0.055, 0, 0, Math.PI*2); x.fill();
      }
      detailPass(x, w, h, 1);
    });
  }
  function banded(colors, storm) {
    return canvasTex((x, w, h) => {
      let y = 0;
      while (y < h) {
        const bh = h * (0.018 + Math.random() * 0.055);
        x.fillStyle = colors[(Math.random() * colors.length) | 0];
        x.fillRect(0, y, w, bh + 1);
        x.globalAlpha = 0.35;
        for (let i = 0; i < 22; i++) {
          x.beginPath();
          x.ellipse(Math.random()*w, y + bh*Math.random(), 30+Math.random()*90, 2.5+Math.random()*5, 0, 0, Math.PI*2);
          x.fillStyle = colors[(Math.random() * colors.length) | 0];
          x.fill();
        }
        x.globalAlpha = 0.2; x.strokeStyle = colors[(Math.random() * colors.length) | 0]; x.lineWidth = 2;
        for (let i = 0; i < 6; i++) {
          x.beginPath();
          x.arc(Math.random() * w, y + bh, 4 + Math.random() * 9, 0, Math.PI * (1 + Math.random()));
          x.stroke();
        }
        x.globalAlpha = 1;
        y += bh;
      }
      if (storm) {
        x.fillStyle = storm; x.globalAlpha = 0.9;
        x.beginPath(); x.ellipse(w*0.68, h*0.62, w*0.055, h*0.045, 0, 0, Math.PI*2); x.fill();
        x.globalAlpha = 0.5; x.strokeStyle = storm; x.lineWidth = 3;
        x.beginPath(); x.ellipse(w*0.68, h*0.62, w*0.075, h*0.06, 0, 0, Math.PI*2); x.stroke();
        x.globalAlpha = 1;
      }
      detailPass(x, w, h, 0.5);
    });
  }
  function cratered(base, dark, light) {
    return canvasTex((x, w, h) => {
      x.fillStyle = base; x.fillRect(0, 0, w, h);
      for (let i = 0; i < 60; i++) blob(x, Math.random()*w, Math.random()*h, 44, dark, 0.14);
      for (let i = 0; i < 80; i++) blob(x, Math.random()*w, Math.random()*h, 18, light, 0.1);
      for (let i = 0; i < 240; i++) {
        craterAt(x, Math.random() * w, Math.random() * h, 1.5 + Math.random() * 15, dark, light, Math.random() < 0.06);
      }
      detailPass(x, w, h, 1.2);
    });
  }
  function earthlike(seaTop, seaMid, greens, capAlpha) {
    return canvasTex((x, w, h) => {
      const sea = x.createLinearGradient(0, 0, 0, h);
      sea.addColorStop(0, seaTop); sea.addColorStop(0.5, seaMid); sea.addColorStop(1, seaTop);
      x.fillStyle = sea; x.fillRect(0, 0, w, h);
      for (let i = 0; i < 30; i++) blob(x, Math.random() * w, Math.random() * h, 60, 'rgba(0,0,30,0.5)', 0.1);
      const centers = [];
      for (let i = 0; i < 24; i++) centers.push([Math.random() * w, h * 0.15 + Math.random() * h * 0.7]);
      for (const c of centers) blob(x, c[0], c[1], 78, '#3a7ab8', 0.3); // shallow-water halo
      for (const c of centers) {
        blob(x, c[0], c[1], 64, greens[(Math.random() * greens.length) | 0], 0.9);
        for (let k2 = 0; k2 < 4; k2++) blob(x, c[0] + (Math.random()-0.5)*150, c[1] + (Math.random()-0.5)*70, 30, greens[(Math.random() * greens.length) | 0], 0.8);
        for (let k2 = 0; k2 < 7; k2++) blob(x, c[0] + (Math.random()-0.5)*190, c[1] + (Math.random()-0.5)*90, 13, greens[(Math.random() * greens.length) | 0], 0.7);
        x.globalAlpha = 0.25; x.fillStyle = '#2a2a1a';
        for (let k2 = 0; k2 < 40; k2++) {
          x.fillRect(c[0] + (Math.random()-0.5)*120, c[1] + (Math.random()-0.5)*60, 2.5, 2.5);
        }
        x.globalAlpha = 1;
      }
      for (let i = 0; i < 14; i++) blob(x, Math.random() * w, h*0.38 + Math.random() * h*0.24, 22, '#c2a25a', 0.4);
      x.globalAlpha = capAlpha; x.fillStyle = '#f4f8ff';
      x.beginPath(); x.ellipse(w/2, 0, w/1.4, h*0.06, 0, 0, Math.PI*2); x.fill();
      x.beginPath(); x.ellipse(w/2, h, w/1.4, h*0.07, 0, 0, Math.PI*2); x.fill();
      detailPass(x, w, h, 1.6);
    }, 2048, 1024);
  }
  const cloudTex = canvasTex((x, w, h) => {
    x.clearRect(0, 0, w, h);
    for (let i = 0; i < 40; i++) blob(x, Math.random() * w, Math.random() * h, 40, '#ffffff', 0.1);
    for (let i = 0; i < 70; i++) blob(x, Math.random() * w, Math.random() * h, 18, '#ffffff', 0.14);
    x.globalAlpha = 0.1; x.fillStyle = '#fff';
    for (let i = 0; i < 60; i++) {
      x.beginPath();
      x.ellipse(Math.random() * w, Math.random() * h, 60 + Math.random() * 120, 4 + Math.random() * 8, 0, 0, Math.PI * 2);
      x.fill();
    }
    x.globalAlpha = 1;
  });
  function starTex(c1, c2, spot1, spot2) {
    return canvasTex((x, w, h) => {
      const g = x.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, c1); g.addColorStop(0.5, c2); g.addColorStop(1, c1);
      x.fillStyle = g; x.fillRect(0, 0, w, h);
      for (let i = 0; i < 500; i++) {
        x.globalAlpha = 0.15;
        x.fillStyle = Math.random() > 0.5 ? spot1 : spot2;
        x.beginPath();
        x.arc(Math.random() * w, Math.random() * h, 4 + Math.random() * 22, 0, Math.PI * 2);
        x.fill();
      }
      x.globalAlpha = 1;
    });
  }
  const ringTex = canvasTex((x, w, h) => {
    const cols = ['#cbb287', '#a89066', '#e2d0a8', '#8f7a55', '#d8c498'];
    let px = 0;
    while (px < w) {
      const bw = 3 + Math.random() * 18;
      x.fillStyle = cols[(Math.random() * cols.length) | 0];
      x.globalAlpha = 0.25 + Math.random() * 0.75;
      x.fillRect(px, 0, bw + 1, h);
      px += bw;
    }
    x.globalAlpha = 1; x.fillStyle = '#000';
    x.fillRect(w * 0.55, 0, w * 0.05, h);
    x.fillRect(w * 0.3, 0, w * 0.015, h);
  }, 512, 8);

  // ---------- Atmosphere shader ----------
  const atmoVert = '#include <common>\n#include <logdepthbuf_pars_vertex>\n' +
    'varying vec3 vNormal; varying vec3 vPosW;\n' +
    'void main(){ vNormal = normalize(mat3(modelMatrix) * normal);\n' +
    'vPosW = (modelMatrix * vec4(position,1.0)).xyz;\n' +
    'gl_Position = projectionMatrix * viewMatrix * vec4(vPosW,1.0);\n' +
    '#include <logdepthbuf_vertex>\n}';
  const atmoFrag = '#include <common>\n#include <logdepthbuf_pars_fragment>\n' +
    'uniform vec3 glowColor; uniform vec3 sunDirection; uniform float fade; uniform float starVisibility; uniform float limbCos; varying vec3 vNormal; varying vec3 vPosW;\n' +
    'void main(){\n#include <logdepthbuf_fragment>\n' +
    'vec3 viewDir = normalize(cameraPosition - vPosW);\n' +
    'vec3 n = normalize(vNormal);\n' +
    'vec3 s = normalize(sunDirection);\n' +
    'float mu = clamp(dot(n, viewDir), 0.0, 1.0);\n' +
    'float sunMu = dot(n, s);\n' +
    'float viewSun = clamp(dot(viewDir, s), -1.0, 1.0);\n' +
    'float opticalDepth = 1.0 / (0.12 + mu * 2.8);\n' +
    'float horizon = pow(1.0 - mu, 2.15);\n' +
    'float day = smoothstep(-0.32, 0.12, sunMu);\n' +
    'float rayleighPhase = 0.75 * (1.0 + viewSun * viewSun);\n' +
    'float g = 0.76; float miePhase = (1.0-g*g) / pow(max(0.08,1.0+g*g-2.0*g*viewSun),1.5);\n' +
    'float sunset = exp(-pow((sunMu + 0.075) * 6.5, 2.0)) * smoothstep(-0.36,0.08,sunMu);\n' +
    'vec3 rayleigh = glowColor * rayleighPhase * (0.28 + 0.72 * day);\n' +
    'vec3 aerosol = vec3(1.0,0.62,0.28) * miePhase * 0.055 * day;\n' +
    'vec3 warm = vec3(1.0,0.16,0.025) * sunset * opticalDepth * 0.22;\n' +
    'vec3 color = (rayleigh + aerosol + warm) * (0.08 + 0.92 * starVisibility);\n' +
    // Blend scattered light over the already drawn stars. The short path at
    // the outer tangent fades out smoothly, while the bright rim hides stars.
    'float glow = horizon * clamp(opticalDepth*.48,0.0,1.0) * (0.08 + 0.92*day) * fade;\n' +
    'float edge = smoothstep(0.0, limbCos*.38, mu);\n' +
    'float alpha = (1.0-exp(-5.0*glow)) * edge;\n' +
    'gl_FragColor = vec4(color * glow * edge / max(alpha,.0001), alpha); }';
  function atmoMaterial(colorHex, surfaceRatio) {
    return new THREE.ShaderMaterial({
      uniforms: {
        glowColor: { value: new THREE.Color(colorHex) },
        sunDirection: { value: new THREE.Vector3(1, 0, 0) },
        fade: { value: 1 },
        starVisibility: { value: 1 },
        limbCos: { value: Math.sqrt(1-surfaceRatio*surfaceRatio) }
      },
      vertexShader: atmoVert, fragmentShader: atmoFrag,
      transparent: true, blending: THREE.NormalBlending, depthTest: true, depthWrite: false, side: THREE.FrontSide
    });
  }

  // ---------- Bodies ----------
  const V3 = (x, y, z) => new THREE.Vector3(x, y, z);
  const planets = [];
  const stars = [];
  const stellarSurfaceMaterials=[];

  function stellarSurfaceMaterial(o){
    const material=new THREE.ShaderMaterial({
      uniforms:{surfaceMap:{value:o.tex},time:{value:0},temperature:{value:(o.temperature||5772)/5772}},
      vertexShader:'#include <common>\n#include <logdepthbuf_pars_vertex>\nvarying vec2 vStarUv;varying vec3 vStarNormal;varying vec3 vStarWorld;\nvoid main(){vStarUv=uv;vStarNormal=normalize(mat3(modelMatrix)*normal);vStarWorld=(modelMatrix*vec4(position,1.0)).xyz;gl_Position=projectionMatrix*viewMatrix*vec4(vStarWorld,1.0);\n#include <logdepthbuf_vertex>\n}',
      fragmentShader:'#include <common>\n#include <logdepthbuf_pars_fragment>\nuniform sampler2D surfaceMap;uniform float time;uniform float temperature;varying vec2 vStarUv;varying vec3 vStarNormal;varying vec3 vStarWorld;\nfloat hash21(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}\nvoid main(){\n#include <logdepthbuf_fragment>\nvec3 n=normalize(vStarNormal);vec3 viewDir=normalize(cameraPosition-vStarWorld);float mu=clamp(dot(n,viewDir),0.0,1.0);vec2 flow=vStarUv+vec2(time*.00035,time*.00011);vec3 base=texture2D(surfaceMap,flow).rgb;float cells=hash21(floor(flow*vec2(420.0,210.0)));float granulation=(cells-.5)*.16;float convection=sin(flow.x*820.0+sin(flow.y*75.0+time*.17)*5.0)*.025;float limb=.38+.62*pow(mu,.46);float facula=pow(1.0-mu,2.0)*max(0.0,granulation)*1.7;vec3 color=base*(limb+granulation+convection+facula)*(1.18+clamp(temperature-.45,0.0,1.8)*.08);gl_FragColor=vec4(color,1.0);\n#include <tonemapping_fragment>\n#include <encodings_fragment>\n}',
      depthWrite:true
    });
    stellarSurfaceMaterials.push(material);return material;
  }

  function orbitPos(center, R, angleDeg, incDeg) {
    const a = angleDeg * Math.PI / 180, inc = incDeg * Math.PI / 180;
    return new THREE.Vector3(
      center.x + R * Math.cos(a),
      center.y + R * Math.sin(a) * Math.sin(inc),
      center.z + R * Math.sin(a) * Math.cos(inc));
  }
  function addOrbitLine(center, R, incDeg) {
    const inc = incDeg * Math.PI / 180, pts = [];
    for (let i = 0; i <= 180; i++) {
      const a = i / 180 * Math.PI * 2;
      pts.push(new THREE.Vector3(
        R * Math.cos(a),
        R * Math.sin(a) * Math.sin(inc),
        R * Math.sin(a) * Math.cos(inc)));
    }
    const g = new THREE.BufferGeometry().setFromPoints(pts);
    const line = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0x3a4a66, transparent: true, opacity: 0.3 }));
    line.userData.universeOrbitGuide = true;
    line.visible = !universeAnnotationsHidden;
    orbitGuides.push(line);
    track(line, center.clone());
  }

  function addPlanet(o) {
    o.r=worldSize(o.r);
    const geo = new THREE.SphereGeometry(o.r, o.detail ? 96 : 64, o.detail ? 64 : 40);
    let mat;
    if (o.emissive) {
      mat = o.blackhole ? new THREE.MeshBasicMaterial({map:o.tex}) : stellarSurfaceMaterial(o);
    } else {
      mat = new THREE.MeshStandardMaterial({
        map: o.tex,
        bumpMap: o.bump === false ? null : o.tex,
        bumpScale: (o.bumpScale != null ? o.bumpScale : 0.45) * o.r * 1e-5,
        roughness: o.hasOcean ? 0.58 : (o.bump === false ? 0.82 : 0.9),
        metalness: 0
      });
      o.reliefPending=o.bump!==false;
    }
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = !o.emissive;
    mesh.receiveShadow = !o.emissive;
    o.qTilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), o.tilt || 0);
    o.spinAxis = new THREE.Vector3(0, 1, 0).applyQuaternion(o.qTilt);
    o.velNow = new THREE.Vector3();
    o.prevCenter = o.center.clone();
    o.spinW = 0;
    mesh.quaternion.copy(o.qTilt);
    track(mesh, o.center);
    o.mesh = mesh;
    o.soi = o.soiMult ? o.r * o.soiMult : o.r * 7;

    if (o.atmosphere) {
      const skyProfile=window.GodmanSkyProfile(o);
      const atmosphereRadius=o.r+(skyProfile?worldMeters(skyProfile.top):o.r*.045);
      o.atmoMat = atmoMaterial(o.atmosphere, o.r/atmosphereRadius);
      const atm = new THREE.Mesh(new THREE.SphereGeometry(atmosphereRadius, 64, 40), o.atmoMat);
      atm.renderOrder=50; // After the stellar background, before local cloud volumes.
      track(atm, o.center);
      o.atmoMesh = atm;
    }
    if (o.clouds) {
      const cl = new THREE.Mesh(
        new THREE.SphereGeometry(o.r * 1.012, o.detail ? 80 : 48, o.detail ? 52 : 30),
        new THREE.MeshStandardMaterial({
          map: o.clouds, transparent: true, opacity: 0.82, depthWrite: false,
          side: THREE.DoubleSide, roughness: 1, metalness: 0, alphaTest: 0.015
        })
      );
      if(o.name==='Earth'){
        // A single mipmapped cloud map resolves weather systems on the disk.
        cl.material.side=THREE.FrontSide;
        cl.material.alphaTest=0;
        cl.scale.setScalar(1.004/1.012);
      }
      cl.castShadow = true;
      cl.quaternion.copy(o.qTilt);
      track(cl, o.center);
      o.cloudMesh = cl;
    }
    if (o.ring) {
      const rg = new THREE.RingGeometry(o.r * 1.4, o.r * 2.3, 96, 1);
      const posAttr = rg.attributes.position, uvAttr = rg.attributes.uv;
      const inner = o.r * 1.4, outer = o.r * 2.3;
      for (let i = 0; i < posAttr.count; i++) {
        const vx = posAttr.getX(i), vy = posAttr.getY(i);
        const rr = Math.sqrt(vx * vx + vy * vy);
        uvAttr.setXY(i, (rr - inner) / (outer - inner), 0.5);
      }
      const ring = new THREE.Mesh(rg, new THREE.MeshStandardMaterial({
        map:ringTex,transparent:true,opacity:.9,side:THREE.DoubleSide,
        roughness:.84,metalness:0,alphaTest:.018,depthWrite:true
      }));
      ring.rotation.x = Math.PI / 2 - 0.35;
      ring.castShadow=true;ring.receiveShadow=true;
      track(ring, o.center);
      o.ringMesh = ring;
    }
    const lw = o.center.clone().add(new THREE.Vector3(0, o.r * 1.8, 0));
    const entry = { spr: null, w: lw, r: o.r, body: o };
    labels.push(entry);
    o.labelEntry = entry;

    planets.push(o);
    return o;
  }

  function ensureBodyLabel(entry) {
    if (entry.spr) return entry.spr;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: canvasTex((x, w, h) => {
        x.font = 'bold 64px Segoe UI, Arial';
        x.textAlign = 'center'; x.textBaseline = 'middle';
        x.shadowColor = '#000'; x.shadowBlur = 14;
        x.fillStyle = '#dceaff';
        x.fillText(entry.body.name.toUpperCase(), w / 2, h / 2);
      }, 512, 128),
      transparent: true, depthWrite: false, opacity: 0.9
    }));
    entry.spr = sprite;
    track(sprite, entry.w);
    sprite.position.copy(entry.w).sub(pos);
    return sprite;
  }

  function addStar(o) {
    o.emissive = true; o.deadly = true; o.isStar = true; o.soiMult = 0.001;
    o.temperature=o.temperature||5772;
    o.luminosity=o.luminosity||Math.pow(o.r/6.96e7,2)*Math.pow(o.temperature/5772,4);
    addPlanet(o);
    // Astronomical point lights lose precision and used to double-light the
    // local scene. A single inverse-square directional primary is updated from
    // the nearest star each frame, which is physically equivalent at local scale.
    function glow(size, pulse) {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({
        map: softSprite(o.glowInner || 'rgba(255,230,150,1)', o.glowMid || 'rgba(255,170,60,0.4)'),
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending
      }));
      s.scale.set(size, size, 1);
      track(s, o.center);
      glows.push({ spr: s, w: o.center, base: size, pulse: pulse, body:o });
      return s;
    }
    glow(o.r * 6.5, false);
    glow(o.r * 3.7, true);
    stars.push(o);
    return o;
  }

  const AU = worldSize(1.496e10);
  const LYS = worldSize(9.461e14);
  const RE = 6.371e5;   // Earth radius in the 1:10 catalog

  function landGreen(r, g, b) { return g > b + 8 || (r > 120 && r > b + 25); }
  function landBright(r, g, b) { return (r + g + b) > 330; }

  // ===== SOL =====
  const sun = addStar({ name: 'Sun', r: 6.96e7, g: 274, center: V3(0, 0, 0),
    tex: starTex('#ffdd55', '#ff9a1f', '#ffe98a', '#e8641b'),
    temperature:5772,luminosity:1,
    lightColor: 0xfff2d0, lightRange: 9e11, glowInner: 'rgba(255,230,150,1)', glowMid: 'rgba(255,170,60,0.4)' });

  // A compact corona sits at the Sun's actual distance, behind the Moon.
  const coronaMap=canvasTex((ctx,width,height)=>{
    const pixels=ctx.createImageData(width,height),data=pixels.data;
    for(let y=0;y<height;y++)for(let x=0;x<width;x++){
      const dx=(x+.5)/width*2-1,dy=(y+.5)/height*2-1;
      const radius=Math.hypot(dx,dy),angle=Math.atan2(dy,dx);
      const streamer=.58+.24*Math.cos(3*angle+.2)+.13*Math.cos(7*angle-1.3)+.05*Math.cos(23*angle);
      const heightAboveLimb=Math.max(0,radius-.30);
      const opacity=(.85*Math.exp(-heightAboveLimb*18)+.35*streamer*Math.exp(-heightAboveLimb*5))*
        (1-THREE.MathUtils.smoothstep(radius,.70,1));
      const index=(y*width+x)*4;
      data[index]=232;data[index+1]=239;data[index+2]=255;
      data[index+3]=Math.round(255*Math.min(1,opacity));
    }
    ctx.putImageData(pixels,0,0);
  },256,256);
  const solarCorona=new THREE.Sprite(new THREE.SpriteMaterial({
    map:coronaMap,transparent:true,depthWrite:false,fog:false,toneMapped:false,blending:THREE.AdditiveBlending
  }));
  solarCorona.scale.set(sun.r*6.6,sun.r*6.6,1);
  solarCorona.visible=false;
  track(solarCorona,sun.center);
  addOrbitLine(sun.center, 0.387 * AU, 3.4);
  const mercury = addPlanet({ name: 'Mercury', r: 2.44e5, g: 3.7, center: orbitPos(sun.center, 0.387 * AU, 25, 3.4), tex: cratered('#8d7f72', '#5f554b', '#b0a293'), bumpScale: 0.6, props: 'rocky', propColor: 0x8d7f72 });
  addOrbitLine(sun.center, 0.723 * AU, 3.39);
  const venus = addPlanet({ name: 'Venus', r: 6.052e5, g: 8.87, center: orbitPos(sun.center, 0.723 * AU, 135, 3.39), tex: rocky('#caa05a', ['#e0bc7a', '#a9803e', '#d8c08e'], 40, null, 30), atmosphere: 0xe8c87a, tilt: 0.05, bumpScale: 0.25, props: 'rocky', propColor: 0xc9a05a });
  addOrbitLine(sun.center, AU, 0);
  const earth = addPlanet({ name: 'Earth', r: RE, g: 9.81, center: orbitPos(sun.center, AU, 0, 0),
    tex: earthlike('#0d3f7a', '#10519e', ['#2e7d32', '#3f8f3f', '#56792f', '#27693f', '#7a6a35'], 0.95),
    atmosphere: 0x6db3ff, clouds: cloudTex, tilt: 0.41, specular: 0x335577, shininess: 16, bumpScale: 0.3,
    hasOcean: true, detail: true, landFn: landGreen, props: 'forest', propColor: 0x2e7d32, trunkColor: 0x6a4a2a, rockColor: 0x8a8d92 });
  const moon = addPlanet({ name: 'Moon', r: 1.737e5, g: 1.62, center: earth.center.clone().add(V3(2.5e7, 1.4e7, 2.5e7).multiplyScalar(worldFactor)), tex: cratered('#9a9a9a', '#6e6e6e', '#c2c2c2'), bumpScale: 0.7, soiMult: 5, props: 'rocky', propColor: 0x9a9a9a });
  const lunarSunDirection={value:new THREE.Vector3()},lunarDiskWeight={value:0},lunarEclipse={value:1};
  const lunarTransmission={value:1};
  const lunarEarthOffset={value:new THREE.Vector3()},lunarSolarAngle={value:.00465};
  moon.mesh.material.onBeforeCompile=shader=>{
    shader.uniforms.lunarSunDirection=lunarSunDirection;
    shader.uniforms.lunarDiskWeight=lunarDiskWeight;
    shader.uniforms.lunarTransmission=lunarTransmission;
    shader.uniforms.lunarEarthOffset=lunarEarthOffset;
    shader.uniforms.lunarSolarAngle=lunarSolarAngle;
    shader.vertexShader=shader.vertexShader
      .replace('#include <common>',`#include <common>
        varying vec3 vLunarOffset;`)
      .replace('#include <begin_vertex>',`#include <begin_vertex>
        vLunarOffset=mat3(modelMatrix)*transformed/${moon.r.toFixed(1)};`);
    shader.fragmentShader=shader.fragmentShader
      .replace('#include <common>',`#include <common>
        varying vec3 vLunarOffset;
        uniform vec3 lunarSunDirection,lunarEarthOffset;
        uniform float lunarDiskWeight,lunarTransmission,lunarSolarAngle;`)
      .replace('gl_FragColor = vec4( outgoingLight, diffuseColor.a );',`
        float lunarIncidence=max(0.,dot(normal,normalize(mat3(viewMatrix)*lunarSunDirection)));
        vec3 earthRay=lunarEarthOffset-vLunarOffset;
        vec3 earthDir=normalize(earthRay);
        float earthAngle=asin(clamp(${(earth.r/moon.r).toFixed(8)}/length(earthRay),0.,1.));
        float separation=atan(length(cross(earthDir,lunarSunDirection)),dot(earthDir,lunarSunDirection));
        float solarLight=smoothstep(earthAngle-lunarSolarAngle,earthAngle+lunarSolarAngle,separation);
        float umbra=1.-smoothstep(.01,.28,solarLight);
        vec3 copper=vec3(.45,.069,.016)*umbra;
        vec3 lunarRadiance=diffuseColor.rgb*(vec3(.009)+(vec3(.95*solarLight)+copper)*sqrt(lunarIncidence));
        gl_FragColor = vec4(mix(outgoingLight,lunarRadiance,lunarDiskWeight),diffuseColor.a);`)
      .replace('#include <fog_fragment>',`
        #ifdef USE_FOG
          vec3 lunarUnfogged=gl_FragColor.rgb;
          #include <fog_fragment>
          gl_FragColor.rgb=mix(gl_FragColor.rgb,lunarUnfogged,lunarDiskWeight*lunarTransmission);
        #endif`);
  };
  moon.mesh.material.customProgramCacheKey=()=> 'moon-earth-shadow';
  addOrbitLine(sun.center, 1.52 * AU, 1.85);
  const mars = addPlanet({ name: 'Mars', r: 3.39e5, g: 3.71, center: orbitPos(sun.center, 1.52 * AU, 305, 1.85), tex: rocky('#b34a26', ['#8c2f12', '#d2693f', '#7a3a20'], 46, '#e8d9c8', 28), atmosphere: 0xd8a080, tilt: 0.44, bumpScale: 0.5, props: 'rocky', propColor: 0x9c4a26 });
  addOrbitLine(sun.center, 5.2 * AU, 1.3);
  const jupiter = addPlanet({ name: 'Jupiter', r: 6.9911e6, g: 24.79, center: orbitPos(sun.center, 5.2 * AU, 55, 1.3), tex: banded(['#c9a06c', '#a9764a', '#e3c8a0', '#8a5a36', '#d8b288'], '#b5502e'), atmosphere: 0xd5bc98, tilt: 0.05, bump: false });
  addOrbitLine(sun.center, 9.58 * AU, 2.49);
  const saturn = addPlanet({ name: 'Saturn', r: 5.8232e6, g: 10.44, center: orbitPos(sun.center, 9.58 * AU, 160, 2.49), tex: banded(['#e0c690', '#c8a86a', '#efe0b8', '#b6925a'], null), atmosphere: 0xd6c08c, ring: true, tilt: 0.47, bump: false });
  addOrbitLine(sun.center, 19.2 * AU, 0.77);
  const uranus = addPlanet({ name: 'Uranus', r: 2.5362e6, g: 8.87, center: orbitPos(sun.center, 19.2 * AU, 240, 0.77), tex: rocky('#7fd4e0', ['#9ae2ea', '#68bcd0'], 24, null, 36), atmosphere: 0x9ae2ea, tilt: 1.7, bump: false });
  addOrbitLine(sun.center, 30.1 * AU, 1.77);
  const neptune = addPlanet({ name: 'Neptune', r: 2.4622e6, g: 11.15, center: orbitPos(sun.center, 30.1 * AU, 95, 1.77), tex: rocky('#2f5bd4', ['#4a78ea', '#244aa8', '#6f93f0'], 32, null, 34), atmosphere: 0x4a78ea, tilt: 0.49, bump: false });

  // Major moons and dwarf planets use the same scale as their parent bodies.
  // They share the existing procedural texture system, keeping the expanded
  // Solar System lightweight and available offline.
  const phobos = addPlanet({ name: 'Phobos', bodyType: 'MOON', r: 1.126e3, g: 0.0057, center: orbitPos(mars.center, worldSize(9.376e5), 15, 1.1), tex: cratered('#76685b','#443c36','#938474'), bump: false });
  const deimos = addPlanet({ name: 'Deimos', bodyType: 'MOON', r: 620, g: 0.003, center: orbitPos(mars.center, worldSize(2.346e6), 210, 1.8), tex: cratered('#82756a','#524941','#a19486'), bump: false });
  phobos.mesh.scale.set(1.16,1,.83);
  deimos.mesh.scale.set(1.21,.96,.84);
  const io = addPlanet({ name: 'Io', bodyType: 'MOON', r: 1.8216e5, g: 1.796, center: orbitPos(jupiter.center, worldSize(4.217e7), 25, 0.04), tex: rocky('#d8bf62',['#f0d878','#9f6a36','#efe4a5'],44,null,28), bump: false });
  const europa = addPlanet({ name: 'Europa', bodyType: 'MOON', r: 1.5608e5, g: 1.315, center: orbitPos(jupiter.center, worldSize(6.711e7), 110, 0.47), tex: rocky('#d9d3bb',['#f1eee1','#9d866d','#c7b99d'],34,null,38), bump: false });
  const ganymede = addPlanet({ name: 'Ganymede', bodyType: 'MOON', r: 2.6341e5, g: 1.428, center: orbitPos(jupiter.center, worldSize(1.0704e8), 205, 0.2), tex: cratered('#7c7164','#4e4944','#a49a8c'), bump: false });
  const callisto = addPlanet({ name: 'Callisto', bodyType: 'MOON', r: 2.4103e5, g: 1.235, center: orbitPos(jupiter.center, worldSize(1.8827e8), 300, 0.28), tex: cratered('#625a52','#332f2c','#8d8378'), bump: false });
  const enceladus = addPlanet({ name: 'Enceladus', bodyType: 'MOON', r: 2.521e4, g: 0.113, center: orbitPos(saturn.center, worldSize(2.3795e7), 40, 0.01), tex: rocky('#e4edf3',['#ffffff','#b9d5e7','#d9e6ef'],24,null,40), bump: false });
  const rhea = addPlanet({ name: 'Rhea', bodyType: 'MOON', r: 7.638e4, g: 0.264, center: orbitPos(saturn.center, worldSize(5.271e7), 140, 0.35), tex: cratered('#aaa59e','#74716d','#d1ccc4'), bump: false });
  const titan = addPlanet({ name: 'Titan', bodyType: 'MOON', r: 2.5747e5, g: 1.352, center: orbitPos(saturn.center, worldSize(1.2219e8), 230, 0.33), tex: rocky('#b8843f',['#d5a258','#936226','#e2b66d'],30,null,32), atmosphere: 0xd58c3b, bump: false });
  const iapetus = addPlanet({ name: 'Iapetus', bodyType: 'MOON', r: 7.346e4, g: 0.223, center: orbitPos(saturn.center, worldSize(3.5608e8), 315, 15.5), tex: rocky('#b8b1a7',['#ede7dd','#514840','#8d8176'],28,null,34), bump: false });
  const triton = addPlanet({ name: 'Triton', bodyType: 'MOON', r: 1.3534e5, g: 0.779, center: orbitPos(neptune.center, worldSize(3.5476e7), 70, 157), tex: rocky('#c2a6a6',['#e5d2cb','#9d7c83','#c8b9aa'],28,null,36), atmosphere: 0x9ab8cf, bump: false });

  const ceres = addPlanet({ name: 'Ceres', bodyType: 'DWARF PLANET', r: 4.73e4, g: 0.27, center: orbitPos(sun.center, 2.77 * AU, 195, 10.6), tex: cratered('#77746e','#4d4b48','#aaa69d'), bump: false });
  const pluto = addPlanet({ name: 'Pluto', bodyType: 'DWARF PLANET', r: 1.1883e5, g: 0.62, center: orbitPos(sun.center, 39.48 * AU, 250, 17.2), tex: rocky('#b99b83',['#e6d0b8','#755e55','#c8ae94'],38,null,32), bump: false });
  const charon = addPlanet({ name: 'Charon', bodyType: 'MOON', r: 6.06e4, g: 0.288, center: orbitPos(pluto.center, worldSize(1.9596e6), 30, 0.1), tex: cratered('#8d8985','#585552','#bbb7b2'), bump: false });
  const haumea = addPlanet({ name: 'Haumea', bodyType: 'DWARF PLANET', r: 7.8e4, g: 0.4, center: orbitPos(sun.center, 43.1 * AU, 330, 28.2), tex: rocky('#d8d7d2',['#f1f3f4','#aaa9a5'],22,null,42), bump: false });
  haumea.mesh.scale.set(1.28, 0.82, 0.76);
  const makemake = addPlanet({ name: 'Makemake', bodyType: 'DWARF PLANET', r: 7.15e4, g: 0.5, center: orbitPos(sun.center, 45.79 * AU, 125, 29), tex: rocky('#a87559',['#d6ad8b','#73483b','#bd8b6d'],28,null,34), bump: false });
  const eris = addPlanet({ name: 'Eris', bodyType: 'DWARF PLANET', r: 1.163e5, g: 0.82, center: orbitPos(sun.center, 67.7 * AU, 45, 44), tex: rocky('#d4d2cd',['#f3f4f2','#aaa8a5','#c5c1bb'],24,null,40), bump: false });

  // ===== PROXIMA CENTAURI (4.25 ly) =====
  const proxima = addStar({ name: 'Proxima Centauri', r: 1.07e7, g: 160, center: V3(0.62, 0.08, -0.5).normalize().multiplyScalar(4.25 * LYS),
    tex: starTex('#ff8a66', '#e0421f', '#ffae8a', '#a82a10'),
    temperature:3042,luminosity:.0017,
    lightColor: 0xffb098, lightRange: 4e10, glowInner: 'rgba(255,140,100,1)', glowMid: 'rgba(220,60,30,0.4)' });
  addOrbitLine(proxima.center, 0.0485 * AU, 4);
  addPlanet({ name: 'Proxima b', r: 1.07 * RE, g: 11, center: orbitPos(proxima.center, 0.0485 * AU, 40, 4),
    tex: rocky('#9c4a3a', ['#c96a4a', '#6e3026', '#e0a080'], 46, null, 30), atmosphere: 0xd98a66, tilt: 0.3, bumpScale: 0.5, props: 'rocky', propColor: 0xa55038 });
  addOrbitLine(proxima.center, 1.489 * AU, 2.5);
  addPlanet({ name: 'Proxima c', r: 1.3 * RE, g: 12, center: orbitPos(proxima.center, 1.489 * AU, 210, 2.5),
    tex: rocky('#b8d8e8', ['#dceef8', '#8ab8d0', '#eef8ff'], 36, null, 34), atmosphere: 0xbfe8ff, tilt: 0.35, bumpScale: 0.3, props: 'rocky', propColor: 0xbfe8ff });

  // ===== ALPHA CENTAURI A & B (4.37 ly, no known planets) =====
  addStar({ name: 'Alpha Centauri A', r: 8.5e7, g: 280, center: V3(0.64, 0.1, -0.48).normalize().multiplyScalar(4.37 * LYS),
    tex: starTex('#fff3c8', '#ffd24a', '#fffbe8', '#e8a01f'), noLight: true,
    temperature:5790,luminosity:1.52,
    glowInner: 'rgba(255,245,200,1)', glowMid: 'rgba(255,210,90,0.4)' });
  addStar({ name: 'Alpha Centauri B', r: 6e7, g: 250, center: V3(0.645, 0.09, -0.475).normalize().multiplyScalar(4.37 * LYS),
    tex: starTex('#ffd9a0', '#ff9a40', '#ffeac8', '#d87a20'), noLight: true,
    temperature:5260,luminosity:.50,
    glowInner: 'rgba(255,215,160,1)', glowMid: 'rgba(255,160,60,0.4)' });

  // ===== SIRIUS (8.6 ly) & BARNARD'S STAR (5.96 ly) =====
  addStar({ name: 'Sirius', r: 1.19e8, g: 320, center: V3(-0.5, -0.2, 0.84).normalize().multiplyScalar(8.6 * LYS),
    tex: starTex('#eaf2ff', '#bcd6ff', '#ffffff', '#9ec0ff'), noLight: true,
    temperature:9940,luminosity:25.4,
    glowInner: 'rgba(220,235,255,1)', glowMid: 'rgba(150,190,255,0.45)' });
  addStar({ name: "Barnard's Star", r: 1.36e7, g: 140, center: V3(0.1, 0.55, 0.83).normalize().multiplyScalar(5.96 * LYS),
    tex: starTex('#ff9a70', '#e04a20', '#ffb89a', '#a83012'), noLight: true,
    temperature:3134,luminosity:.0035,
    glowInner: 'rgba(255,150,110,1)', glowMid: 'rgba(220,70,30,0.4)' });

  // ===== TRAPPIST-1 (40.7 ly): 7 real rocky worlds =====
  const trappist = addStar({ name: 'TRAPPIST-1', r: 8.4e6, g: 180, center: V3(-0.3, -0.15, -0.94).normalize().multiplyScalar(40.7 * LYS),
    tex: starTex('#ff7a55', '#c83a18', '#ff9a80', '#902a0a'),
    temperature:2566,luminosity:.00055,
    lightColor: 0xff9a80, lightIntensity: 2.0, lightRange: 2e10, glowInner: 'rgba(255,130,90,1)', glowMid: 'rgba(200,55,25,0.4)' });
  (function () {
    const data = [
      ['b', 1.12, 0.0115, '#7a4a30', ['#9c6a48', '#5a3520', '#b88a60'], 'rocky'],
      ['c', 1.10, 0.0158, '#8a5038', ['#aa7050', '#6a3a26', '#c89070'], 'rocky'],
      ['d', 0.78, 0.0223, '#9a8a6a', ['#b8a888', '#7a6a4a', '#d0c0a0'], 'rocky'],
      ['e', 0.91, 0.0293, '#5a7a8a', ['#7a9aaa', '#3a5a6a', '#a0c0d0'], 'rocky'],
      ['f', 1.05, 0.0385, '#8ab0c8', ['#aad0e8', '#6a90a8', '#cae8f8'], 'rocky'],
      ['g', 1.13, 0.0469, '#a0c4d8', ['#c0e4f0', '#80a4b8', '#e0f4ff'], 'rocky'],
      ['h', 0.76, 0.0619, '#c0d8e8', ['#e0f0f8', '#a0b8c8', '#f0f8ff'], 'ice']
    ];
    for (let i = 0; i < data.length; i++) {
      const d = data[i];
      addOrbitLine(trappist.center, d[2] * AU, 2 + i * 0.5);
      addPlanet({ name: 'TRAPPIST-1' + d[0], r: d[1] * RE, g: d[1] * 9.8, center: orbitPos(trappist.center, d[2] * AU, i * 51, 2 + i * 0.5),
        tex: rocky(d[3], d[4], 40, null, 28), bumpScale: 0.45, props: d[5], propColor: parseInt(d[3].slice(1), 16) });
    }
  })();

  // ===== KEPLER-186 (~580 ly) =====
  const kepler = addStar({ name: 'Kepler-186', r: 3.9e7, g: 188, center: V3(-0.78, -0.09, 0.62).normalize().multiplyScalar(580 * LYS),
    tex: starTex('#ff8a66', '#e0421f', '#ffae8a', '#a82a10'),
    temperature:3788,luminosity:.055,
    lightColor: 0xffb098, lightIntensity: 2.0, lightRange: 1.4e10, glowInner: 'rgba(255,140,100,1)', glowMid: 'rgba(220,60,30,0.4)' });
  addOrbitLine(kepler.center, 0.0378 * AU, 3);
  addPlanet({ name: 'Kepler-186b', r: 1.07 * RE, g: 10.5, center: orbitPos(kepler.center, 0.0378 * AU, 290, 3),
    tex: rocky('#2a2125', ['#d04a1a', '#7a2a10', '#3a2a22', '#ff7a2a'], 56, null, 22), atmosphere: 0xcc4422, tilt: 0.2, bumpScale: 0.65, props: 'rocky', propColor: 0x3a2a22 });
  addOrbitLine(kepler.center, 0.432 * AU, 5);
  addPlanet({ name: 'Kepler-186f', r: 1.17 * RE, g: 11.5, center: orbitPos(kepler.center, 0.432 * AU, 120, 5),
    tex: earthlike('#3a2f5e', '#4a3d78', ['#8a5fb0', '#6a4a92', '#b08ad0', '#5a3a80'], 0.85),
    atmosphere: 0xa080d8, clouds: cloudTex, tilt: 0.4, specular: 0x443366, shininess: 14, bumpScale: 0.3,
    hasOcean: true, landFn: landBright, props: 'rocky', propColor: 0x9a6fd0, rockColor: 0x6a5a85 });

  // ===== KEPLER-452 (~1400 ly) =====
  const k452 = addStar({ name: 'Kepler-452', r: 7.7e7, g: 270, center: V3(0.45, 0.3, 0.84).normalize().multiplyScalar(1400 * LYS),
    tex: starTex('#fff0c0', '#ffce5a', '#fff8e0', '#e8a830'),
    temperature:5757,luminosity:1.2,
    lightColor: 0xfff0d0, lightRange: 5e10, glowInner: 'rgba(255,240,200,1)', glowMid: 'rgba(255,200,90,0.4)' });
  addOrbitLine(k452.center, 1.046 * AU, 2);
  addPlanet({ name: 'Kepler-452b', r: 1.5 * RE, g: 14.7, center: orbitPos(k452.center, 1.046 * AU, 75, 2),
    tex: earthlike('#0d4a6a', '#0f5e88', ['#3a8a3a', '#4f9a44', '#6a8a30', '#2a7a4a'], 0.9),
    atmosphere: 0x7ac0e8, clouds: cloudTex, tilt: 0.35, specular: 0x336688, shininess: 15, bumpScale: 0.3,
    hasOcean: true, landFn: landGreen, props: 'rocky', propColor: 0x3a8a3a, rockColor: 0x7a8a7a });

  // ===== 51 PEGASI (50 ly): first exoplanet ever found =====
  const peg51 = addStar({ name: '51 Pegasi', r: 8.6e7, g: 270, center: V3(0.9, 0.2, 0.39).normalize().multiplyScalar(50.6 * LYS),
    tex: starTex('#fff0c8', '#ffd05a', '#fff8e8', '#e8aa30'),
    temperature:5793,luminosity:1.36,
    lightColor: 0xfff0d0, lightRange: 3e10, glowInner: 'rgba(255,240,200,1)', glowMid: 'rgba(255,205,90,0.4)' });
  addOrbitLine(peg51.center, 0.0527 * AU, 2);
  addPlanet({ name: '51 Pegasi b', r: 1.27 * 6.9911e6, g: 22, center: orbitPos(peg51.center, 0.0527 * AU, 200, 2),
    tex: banded(['#e8b870', '#c89048', '#f8d8a0', '#a87030', '#ffc880'], null), tilt: 0.1, bump: false });

  // ===== REAL MOTION: true rotation & orbital periods, time compressed =====
  const TIME_SCALE = 100;           // 1 real second = 100 simulated seconds
  const HOUR = 3600, DAY = 86400;
  const byName = n => planets.find(p => p.name === n);
  function setMotion(p, spinHours, parent, periodDays, R, ang0Deg, incDeg) {
    if (spinHours) {
      p.spinW = (Math.PI * 2) / (spinHours * HOUR);   // rad per simulated second
      const q0 = new THREE.Quaternion().setFromAxisAngle(p.spinAxis, Math.random() * Math.PI * 2);
      p.mesh.quaternion.premultiply(q0);
    }
    if (parent) {
      p.orbit = { parent: parent, R: R, ang: ang0Deg * Math.PI / 180,
                  inc: incDeg * Math.PI / 180, w: (Math.PI * 2) / (periodDays * DAY) };
    }
  }
  setMotion(sun, 601);
  setMotion(mercury, 1407.5, sun, 87.97, 0.387 * AU, 25, 3.4);
  setMotion(venus, -5832.5, sun, 224.7, 0.723 * AU, 135, 3.39);  // retrograde
  setMotion(earth, 23.93, sun, 365.25, AU, 0, 0);
  setMotion(moon, 655.7, earth, 27.32, worldSize(3.84e7), 35, 5.1);          // tidally locked
  setMotion(mars, 24.62, sun, 687, 1.52 * AU, 305, 1.85);
  setMotion(jupiter, 9.93, sun, 4332.6, 5.2 * AU, 55, 1.3);
  setMotion(saturn, 10.66, sun, 10759, 9.58 * AU, 160, 2.49);
  setMotion(uranus, -17.24, sun, 30687, 19.2 * AU, 240, 0.77);
  setMotion(neptune, 16.11, sun, 60190, 30.1 * AU, 95, 1.77);
  setMotion(phobos, 7.65, mars, 0.319, worldSize(9.376e5), 15, 1.1);
  setMotion(deimos, 30.3, mars, 1.263, worldSize(2.346e6), 210, 1.8);
  setMotion(io, 42.46, jupiter, 1.769, worldSize(4.217e7), 25, 0.04);
  setMotion(europa, 85.2, jupiter, 3.551, worldSize(6.711e7), 110, 0.47);
  setMotion(ganymede, 171.7, jupiter, 7.155, worldSize(1.0704e8), 205, 0.2);
  setMotion(callisto, 400.5, jupiter, 16.689, worldSize(1.8827e8), 300, 0.28);
  setMotion(enceladus, 32.9, saturn, 1.37, worldSize(2.3795e7), 40, 0.01);
  setMotion(rhea, 108.5, saturn, 4.52, worldSize(5.271e7), 140, 0.35);
  setMotion(titan, 382.7, saturn, 15.95, worldSize(1.2219e8), 230, 0.33);
  setMotion(iapetus, 1903, saturn, 79.33, worldSize(3.5608e8), 315, 15.5);
  setMotion(triton, -141.0, neptune, 5.877, worldSize(3.5476e7), 70, 157);
  setMotion(ceres, 9.07, sun, 1682, 2.77 * AU, 195, 10.6);
  setMotion(pluto, -153.3, sun, 90560, 39.48 * AU, 250, 17.2);
  setMotion(charon, 153.3, pluto, 6.387, worldSize(1.9596e6), 30, 0.1);
  setMotion(haumea, 3.92, sun, 103774, 43.1 * AU, 330, 28.2);
  setMotion(makemake, 22.8, sun, 111845, 45.79 * AU, 125, 29);
  setMotion(eris, 25.9, sun, 203830, 67.7 * AU, 45, 44);
  setMotion(proxima, 1983);
  setMotion(byName('Proxima b'), 11.19 * 24, proxima, 11.19, 0.0485 * AU, 40, 4);   // tidally locked
  setMotion(byName('Proxima c'), 30, proxima, 1884, 1.489 * AU, 210, 2.5);
  setMotion(byName('Alpha Centauri A'), 528);
  setMotion(byName('Alpha Centauri B'), 980);
  setMotion(byName('Sirius'), 134);
  setMotion(byName("Barnard's Star"), 3120);
  setMotion(trappist, 79);
  (function () {
    const orb = [['b', 1.51, 0.0115], ['c', 2.42, 0.0158], ['d', 4.05, 0.0223], ['e', 6.10, 0.0293],
                 ['f', 9.21, 0.0385], ['g', 12.35, 0.0469], ['h', 18.77, 0.0619]];
    for (let i = 0; i < orb.length; i++) {
      setMotion(byName('TRAPPIST-1' + orb[i][0]), orb[i][1] * 24, trappist, orb[i][1], orb[i][2] * AU, i * 51, 2 + i * 0.5);
    }
  })();
  setMotion(kepler, 814);
  setMotion(byName('Kepler-186b'), 3.89 * 24, kepler, 3.89, 0.0378 * AU, 290, 3);
  setMotion(byName('Kepler-186f'), 129.9 * 24, kepler, 129.9, 0.432 * AU, 120, 5);
  setMotion(k452, 638);
  setMotion(byName('Kepler-452b'), 32, k452, 384.8, 1.046 * AU, 75, 2);
  setMotion(peg51, 504);
  setMotion(byName('51 Pegasi b'), 4.23 * 24, peg51, 4.23, 0.0527 * AU, 200, 2);

  // Additional confirmed systems from the bundled NASA Exoplanet Archive
  // snapshot. Shared surface archetypes keep dozens of new worlds inexpensive;
  // their measured sizes, masses, orbits, periods, temperatures and positions
  // remain distinct and drive physics, scale, light and motion.
  (function buildNasaSystems(){
    const systems=window.GODMAN_NASA_SYSTEMS||[];
    if(!systems.length)return;
    const surfaceTextures={
      hot:rocky('#3d1b14',['#7c2717','#d75821','#281515','#f09a3f'],48,null,24),
      rock:rocky('#746b5c',['#9b8d76','#4c4944','#b6aa91','#686052'],42,null,31),
      cold:rocky('#9aa8ad',['#d6e1e4','#64757f','#b9c8cc','#778b91'],34,null,38),
      ice:rocky('#c6d8dc',['#eef7f8','#8fa8b4','#dbe8e9','#708d9a'],30,null,40),
      neptune:banded(['#3e7192','#73a9bf','#28546f','#8ac2d1','#416c88'],null),
      gas:banded(['#b78a5d','#d8b47f','#806044','#ead0a7','#9f704b'],'#8f4936')
    };
    const starTextures={
      red:starTex('#ff8b68','#cf361b','#ffb090','#8d210e'),
      orange:starTex('#ffd09a','#e5792d','#ffe5bd','#b95118'),
      yellow:starTex('#fff0bf','#efb53c','#fff9de','#cf7820'),
      white:starTex('#e9f1ff','#b9d1ff','#ffffff','#86a8ea')
    };
    function starAppearance(temp){return temp<3400?'red':temp<5000?'orange':temp<7500?'yellow':'white';}
    function planetAppearance(radius,temp,name){
      if(name==='55 Cancri e')return{tex:surfaceTextures.hot,bumpScale:.62,atmosphere:0xb76b44};
      if(radius>6)return{tex:surfaceTextures.gas,bump:false,atmosphere:0xd5a46f};
      if(radius>1.8)return{tex:surfaceTextures.neptune,bump:false,atmosphere:0x70a9c7};
      if(temp>850)return{tex:surfaceTextures.hot,bumpScale:.62};
      if(temp<190)return{tex:surfaceTextures.ice,bumpScale:.42};
      if(temp<245)return{tex:surfaceTextures.cold,bumpScale:.5};
      return{tex:surfaceTextures.rock,bumpScale:.56};
    }
    for(let si=0;si<systems.length;si++){
      const s=systems[si],ra=s.ra*Math.PI/180,dec=s.dec*Math.PI/180;
      const center=V3(Math.cos(dec)*Math.cos(ra),Math.sin(dec),Math.cos(dec)*Math.sin(ra)).multiplyScalar(s.distanceLy*LYS);
      const stellarRadius=s.radius*6.96e7,stellarGravity=274*s.mass/(s.radius*s.radius);
      const luminosity=s.radius*s.radius*Math.pow(s.temp/5772,4),klass=starAppearance(s.temp);
      const host=addStar({name:s.name,r:stellarRadius,g:stellarGravity,center:center,
        tex:starTextures[klass],temperature:s.temp,luminosity:luminosity,noLight:true,
        glowInner:klass==='red'?'rgba(255,125,90,1)':klass==='orange'?'rgba(255,195,130,1)':'rgba(255,240,205,1)',
        glowMid:klass==='red'?'rgba(210,55,25,.4)':'rgba(255,170,65,.4)'});
      host.archiveData={source:'NASA Exoplanet Archive',distanceLy:s.distanceLy};
      for(let pi=0;pi<s.planets.length;pi++){
        const d=s.planets[pi],radiusEarth=d[1],massEarth=d[2],orbitAu=d[3],periodDays=d[4],eqTemp=d[5];
        const appearance=planetAppearance(radiusEarth,eqTemp,d[0]),inclination=.6+(pi%5)*.62,angle=(si*83+pi*137)%360;
        const world=addPlanet(Object.assign({name:d[0],bodyType:'EXOPLANET',r:radiusEarth*RE,
          g:9.81*massEarth/(radiusEarth*radiusEarth),center:orbitPos(host.center,orbitAu*AU,angle,inclination),
          tilt:.08+(pi%4)*.11,props:'rocky',propColor:0x77736c},appearance));
        world.archiveData={source:'NASA Exoplanet Archive',eqTemp:eqTemp,massEarth:massEarth,radiusEarth:radiusEarth};
        setMotion(world,0,host,periodDays,orbitAu*AU,angle,inclination);
      }
    }
  })();

  // ===== SAGITTARIUS A* — the supermassive black hole at the galaxy's heart (26,670 ly) =====
  // M87/EHT measurements and stellar-orbit estimates put Sgr A* near
  // 4.3 million solar masses: Schwarzschild radius ~= 12.7 million km.
  // Catalog radii are authored at 1:10 and converted by addPlanet.
  const blackhole = addPlanet({ name: 'Sagittarius A*', r: 1.27e9, g: worldMeters(3.54e6),
    center: V3(0.45, -0.2, 0.87).normalize().multiplyScalar(26670 * LYS),
    tex: canvasTex((x, w, h) => { x.fillStyle = '#000'; x.fillRect(0, 0, w, h); }, 64, 32),
    emissive: true });
  blackhole.isStar = true; blackhole.blackhole = true; blackhole.soiMult = 0.001;
  blackhole.searchAliases=['black hole','blackhole','Sgr A*','Sgr A','event horizon','galactic center'];
  stars.push(blackhole); // its gravity joins the stellar fallback field
  (function buildBlackhole() {
    // Trace Schwarzschild null rays in units of the horizon radius.
    // The optical metric is non-rotating; the emitting gas still orbits.
    blackhole.mesh.material.visible = false;
    blackhole.diskBands = [];
    blackhole.diskNormalWorld = V3(0.18, 0.96, 0.22).normalize();
    const lensMat = new THREE.ShaderMaterial({
      uniforms: {
        time: { value: 0 },
        diskNormal: { value: V3(0, 1, 0) },
        galacticPole: { value: V3(0, 1, 0) },
        sceneTexture: { value: null },
        sceneDepthTexture: { value: null },
        viewport: { value: new THREE.Vector2(1, 1) },
        schwarzschildUv: { value: new THREE.Vector2(1e-6, 1e-6) },
        observerDistanceRs: { value: 48 },
        tanHalfFov: { value: 0.577350269 },
        lensDepth: { value: 1 },
        jetStrength: { value: 0 },
        traceSteps: { value: 112 }
      },
      vertexShader: [
        'varying vec2 vUv;',
        'void main(){',
        '  vUv = uv;',
        '  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);',
        '}'
      ].join('\n'),
      fragmentShader: [
        'precision highp float;',
        'varying vec2 vUv;',
        'uniform float time;',
        'uniform vec3 diskNormal,galacticPole;',
        'uniform sampler2D sceneTexture;',
        'uniform sampler2D sceneDepthTexture;',
        'uniform vec2 viewport;',
        'uniform vec2 schwarzschildUv;',
        'uniform float observerDistanceRs;',
        'uniform float tanHalfFov;',
        'uniform float lensDepth;',
        'uniform float jetStrength;',
        'uniform int traceSteps;',
        'const float PI = 3.141592653589793;',
        'float hash21(vec2 p){',
        '  p = fract(p * vec2(123.34, 456.21));',
        '  p += dot(p, p + 45.32);',
        '  return fract(p.x * p.y);',
        '}',
        'float noise(vec2 p){',
        '  vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f);',
        '  return mix(mix(hash21(i),hash21(i+vec2(1.,0.)),f.x),',
        '             mix(hash21(i+vec2(0.,1.)),hash21(i+vec2(1.,1.)),f.x),f.y);',
        '}',
        'vec3 blackbody(float t){',
        '  t = clamp(t, 0.0, 1.6);',
        '  vec3 redHot = vec3(0.72, 0.055, 0.008);',
        '  vec3 goldHot = vec3(1.0, 0.43, 0.07);',
        '  vec3 whiteHot = vec3(1.0, 0.92, 0.76);',
        '  vec3 blueHot = vec3(0.72, 0.84, 1.0);',
        '  vec3 c = mix(redHot, goldHot, smoothstep(0.05,0.55,t));',
        '  c = mix(c, whiteHot, smoothstep(0.45,1.0,t));',
        '  return mix(c, blueHot, smoothstep(1.0,1.55,t));',
        '}',
        'void main(){',
        '  const float extent=18.0;',
        '  vec2 screenUv=gl_FragCoord.xy/max(viewport,vec2(1.0));',
        // The universe uses logarithmic depth, so compare against the captured
        // logarithmic depth texture directly.  This keeps the astronaut and
        // other true foreground geometry, while no distant star can punch a
        // hole through the shadow because of incompatible depth conventions.
        '  float foregroundDepth=texture2D(sceneDepthTexture,clamp(screenUv,0.0,1.0)).x;',
        '  if(foregroundDepth+0.00002<lensDepth) discard;',
        '  vec3 baseScene=texture2D(sceneTexture,clamp(screenUv,0.0,1.0)).rgb;',
        // Start each backwards ray at the player's actual radius when close
        // to the hole. Beyond 48 rs the remaining weak-field bend is folded
        // into the asymptotic direction, avoiding needless empty integration.
        '  vec2 impact=(vUv-0.5)*2.0*extent;',
        '  float observerR=min(observerDistanceRs,48.0);',
        '  float observerLapse=sqrt(max(0.0001,1.0-1.0/observerDistanceRs));',
        '  vec3 initialRay=normalize(vec3(impact,-observerDistanceRs));',
        // Conserved b=L/E from the static observer's orthonormal frame.
        // Far rays start on the near-field plane with the same b and E=1.
        '  float b=observerDistanceRs*length(initialRay.xy)/observerLapse;',
        '  float h2=b*b;',
        '  vec3 p=vec3(impact*(1.0-observerR/observerDistanceRs),observerR);',
        '  float r0=length(p);',
        '  vec3 radial0=p/r0;',
        '  vec3 tangent0=initialRay-radial0*dot(initialRay,radial0);',
        '  float radialSpeed=-sqrt(max(0.0,1.0-h2/(r0*r0)*(1.0-1.0/r0)));',
        '  vec3 ray=radial0*radialSpeed+tangent0*(b/(r0*max(length(tangent0),1e-8)));',
        '  vec3 n=normalize(diskNormal);',
        '  const float criticalImpact=2.598076211353316;',
        '  float captureAA=max(0.006,0.65/max(viewport.y,1.0)/max(schwarzschildUv.y,1e-8));',
        '  float previousPlane=dot(p,n);',
        '  float opacity=0.0;',
        '  vec3 radiance=vec3(0.0);',
        '  bool captured=false;',
        '  bool escaped=false;',
        '  int budget=abs(b-criticalImpact)<.055?172:traceSteps;',
        '  for(int i=0;i<172;i++){',
        '    if(i>=budget)break;',
        '    float r=length(p);',
        '    if(r<=1.0){captured=true;break;}',
        // Kick-drift-kick preserves angular momentum because both kicks are
        // radial. Use shorter steps near the unstable photon orbit.
        '    float ds=clamp((r-1.2)*.17,.04,1.8);',
        '    float r2=r*r;',
        '    vec3 halfRay=ray-.75*h2*p*ds/(r2*r2*r);',
        '    vec3 nextP=p+halfRay*ds;',
        '    float nextR=max(length(nextP),.8);',
        '    float nextR2=nextR*nextR;',
        '    vec3 nextRay=halfRay-.75*h2*nextP*ds/(nextR2*nextR2*nextR);',
        '    vec3 midRay=halfRay;',
        '    float midR=length((p+nextP)*.5);',
        '    float nextPlane=dot(nextP,n);',
        // Gargantua's recognizable shape comes from an optically substantial,
        // geometrically thin disk.  Detect true ray/plane crossings so the
        // disk remains continuous even when an adaptive step is wider than it.
        '    vec3 sampleP=(p+nextP)*0.5;',
        '    float crossed=1.0-step(0.0,previousPlane*nextPlane);',
        '    float planeDelta=previousPlane-nextPlane;',
        '    float crossT=clamp(previousPlane/(abs(planeDelta)<.000001?.000001:planeDelta),0.0,1.0);',
        '    vec3 crossingP=mix(p,nextP,crossT);',
        '    vec3 diskP=mix(sampleP,crossingP,crossed);',
        '    vec3 cylindrical=diskP-n*dot(diskP,n);',
        '    float rr=length(cylindrical);',
        '    float height=abs(dot(sampleP,n));',
        '    float scaleHeight=.018+rr*.0065;',
        '    float vertical=max(exp(-0.5*pow(height/scaleHeight,2.0)),crossed);',
        // Stable circular orbits start at r=3 rs in Schwarzschild spacetime.
        '    float radialWindow=smoothstep(3.0,3.35,rr)*(1.0-smoothstep(12.5,17.0,rr));',
        '    if(radialWindow>0.0001 && opacity<0.985){',
        '        vec3 radial=normalize(cylindrical);',
        '        vec3 tangent=normalize(cross(n,radial));',
        '        float beta=sqrt(0.5/(rr-1.0));',
        '        float gamma=1.0/sqrt(max(0.01,1.0-beta*beta));',
        '        vec3 rayRadial=normalize(diskP);',
        '        float rayRadialSpeed=dot(midRay,rayRadial);',
        '        float lapse=sqrt(max(0.0001,1.0-1.0/length(diskP)));',
        '        vec3 photonToObserver=normalize(-(rayRadial*rayRadialSpeed+lapse*(midRay-rayRadial*rayRadialSpeed)));',
        '        float doppler=1.0/(gamma*max(0.12,1.0-dot(tangent*beta,photonToObserver)));',
        '        float grav=sqrt(max(0.0,1.0-1.0/rr));',
        // Divide by the observer lapse as well as multiplying by the emitter
        // lapse: a nearby player measures the correct local frequency shift.
        '        float shift=clamp(grav*doppler/max(observerLapse,0.08),0.08,2.8);',
        '        float inflow=pow(3.0/max(rr,1.12),1.42);',
        '        float density=vertical*radialWindow*inflow;',
        '        vec3 diskX=normalize(cross(n,abs(n.y)>.9?vec3(1.,0.,0.):vec3(0.,1.,0.)));',
        '        float angle=atan(dot(radial,cross(n,diskX)),dot(radial,diskX));',
        '        float phase=angle-time*0.18/pow(max(rr,1.0),1.5);',
        // Radial structure dominates real thin disks; weak azimuthal noise
        // breaks perfect rings without producing the old artificial spokes.
        '        float broad=noise(vec2(rr*.52-time*.012,phase*.46));',
        '        float filament=noise(vec2(rr*2.25-time*.038,phase*1.15));',
        '        float turbulence=.72+.19*broad+.09*filament;',
        '        density*=turbulence;',
        '        float restTemperature=clamp(pow(inflow,.29)*.74,.22,1.08);',
        // Specific intensity follows I_nu / nu^3 along the ray.
        '        float relativisticIntensity=pow(shift,3.0);',
        '        vec3 emission=blackbody(restTemperature*shift)*density*relativisticIntensity;',
        '        float opticalPath=mix(ds*1.6,2.8,crossed);',
        '        float a=clamp(1.0-exp(-density*opticalPath),0.0,.88);',
        '        radiance+=(1.0-opacity)*emission*a*4.8;',
        '        opacity+=(1.0-opacity)*a;',
        '    }',
        // Optional plasma emissivity outside the horizon, symmetric in
        // the rest frame. Doppler beaming makes the approaching side brighter.
        '    if(jetStrength>0.0&&midR>1.08&&opacity<.985){',
        '      float z=dot(sampleP,n),height=abs(z);',
        '      if(height>1.2&&height<15.0){',
        '        float width=.22+.19*sqrt(height);',
        '        float rho=length(sampleP-n*z)/width;',
        '        float column=exp(-rho*rho*2.0)*smoothstep(1.2,2.1,height)*(1.0-smoothstep(9.0,15.0,height));',
        '        float beta=.74; float mu=dot(n*sign(z),normalize(-midRay));',
        '        float g=sqrt(1.0-1.0/midR)*sqrt(1.0-beta*beta)/max(.1,1.0-beta*mu)/observerLapse;',
        '        float pulse=.75+.25*noise(vec2(height*.8-time*.32,rho));',
        '        radiance+=(1.0-opacity)*vec3(.32,.55,1.0)*jetStrength*column*pulse*pow(clamp(g,.05,3.0),3.0)*ds/(1.0+height*.18);',
        '      }',
        '    }',
        '    p=nextP; ray=nextRay; previousPlane=nextPlane;',
        '    if(r>max(20.0,observerR*.72)&&dot(p,ray)>0.0){escaped=true;break;}',
        '  }',
        // Reproject the ray's escaped direction into the pre-rendered scene.
        // Unlike the former procedural replacement stars, this bends the
        // actual star field, nebulae, and every other object behind Sgr A*.
        '  vec3 background=baseScene;',
        '  if(escaped && !captured){',
        // Reprojection uses the change in asymptotic ray angle. Subtracting
        // the initial slope means a zero-mass ray samples the original pixel,
        // eliminating the old rubber-sheet drift during camera motion.
        '    vec2 initialSlope=initialRay.xy/max(0.03,-initialRay.z);',
        '    vec2 finalSlope=ray.xy/max(0.03,-ray.z);',
        '    vec2 bend=finalSlope-initialSlope;',
        '    vec2 angularUv=vec2(bend.x/max(viewport.x/viewport.y,0.001),bend.y)/(2.0*max(tanHalfFov,0.001));',
        '    vec2 lensedUv=screenUv+angularUv;',
        // The camera capture has finite coverage. Off-screen rays get a
        // dim galactic background rather than repeating the edge pixels.
        '    float border=min(min(lensedUv.x,lensedUv.y),min(1.0-lensedUv.x,1.0-lensedUv.y));',
        '    float available=smoothstep(0.0,.045,border)*(1.0-smoothstep(-.10,-.025,normalize(ray).z));',
        '    float latitude=dot(normalize(ray),galacticPole);',
        '    background=vec3(.008,.009,.012)+vec3(.022,.017,.012)*exp(-latitude*latitude*30.0);',
        '    if(available>0.0){',
        '      float sourceDepth=texture2D(sceneDepthTexture,lensedUv).x;',
        '      if(sourceDepth+0.00002>=lensDepth)background=mix(background,texture2D(sceneTexture,lensedUv).rgb,available);',
        '    }',
        '  }',
        // Only the background is captured. Foreground accretion and jet
        // emission collected before the ray reaches the horizon remains.
        '  float captureMask=observerDistanceRs<=1.5?1.0:1.0-smoothstep(criticalImpact-captureAA,criticalImpact+captureAA,b);',
        '  if(captured)captureMask=1.0;',
        '  vec3 color=(vec3(1.0)-exp(-radiance))+(1.0-opacity)*background*(1.0-captureMask);',
        '  float edgeAlpha=max(1.0-smoothstep(15.0,18.0,b),max(opacity,captureMask));',
        '  if(edgeAlpha<0.01) discard;',
        '  gl_FragColor=vec4(clamp(color,0.0,1.0),clamp(edgeAlpha,0.0,1.0));',
        '}'
      ].join('\n'),
      transparent: true,
      depthWrite: true,
      depthTest: false,
      side: THREE.DoubleSide
    });
    // A circular tracing surface guarantees that the finite lens pass can
    // never reveal the corners of a rectangular full-screen quad against the
    // deep sky, even at extreme intergalactic viewing distances.
    const lens = new THREE.Mesh(new THREE.CircleGeometry(1,128),lensMat);
    lens.scale.set(blackhole.r*36,blackhole.r*36,1);
    lens.frustumCulled=false;
    // Draw after the game's transparent star layers so captured rays remain
    // truly black while the shader supplies their lensed replacement outside.
    lens.renderOrder=9999;
    track(lens,blackhole.center);
    blackhole.lensingMesh=lens;
    blackhole.lensingMaterial=lensMat;
    blackhole.captureTarget=null;
    blackhole.captureSize=new THREE.Vector2();
    blackhole.viewportSize=new THREE.Vector2();
    blackhole.schwarzschildUv=new THREE.Vector2();
    blackhole.viewVector=new THREE.Vector3();
    blackhole.projectedCenter=new THREE.Vector3();
    blackhole.passActive=false;
    blackhole.effectRadiusPx=0;
    blackhole.captureReady=false;
    blackhole.lastCaptureTime=-Infinity;
  })();

  // Searchable stellar atlas. These real named stars are rendered in a single
  // GPU point batch and stay outside the gravity/landing loops. Distances are
  // in light-years; RA/Dec places them in the correct part of the sky.
  const catalogStars = [];
  const catalogOrigin = new THREE.Vector3();
  (function buildStellarAtlas() {
    const data = [
      ['Wolf 359',7.86,10.94,7.0,0xff9a78],['Lalande 21185',8.31,11.05,35.97,0xffb18a],
      ['Luyten 726-8',8.73,1.65,-17.95,0xff856f],['Ross 154',9.69,18.83,-23.84,0xff8b70],
      ['Ross 248',10.32,23.70,44.18,0xff9b78],['Epsilon Eridani',10.48,3.55,-9.46,0xffc27d],
      ['Lacaille 9352',10.72,23.10,-35.85,0xffa07f],['Ross 128',11.01,11.79,0.80,0xff9776],
      ['EZ Aquarii',11.11,22.65,-15.30,0xff8b71],['Procyon',11.46,7.66,5.23,0xfff3db],
      ['61 Cygni',11.40,21.12,38.75,0xffbb76],['Struve 2398',11.52,18.71,59.63,0xff9978],
      ['Groombridge 34',11.62,0.31,43.79,0xff9877],['Epsilon Indi',11.87,22.06,-56.79,0xffa97b],
      ['Tau Ceti',11.91,1.73,-15.94,0xffd99e],['Luyten’s Star',12.36,7.45,5.23,0xff9674],
      ['Teegarden’s Star',12.50,2.89,16.88,0xff7f6d],['Kapteyn’s Star',12.83,5.19,-45.02,0xff8c70],
      ['Altair',16.73,19.85,8.87,0xf4f5ff],['Fomalhaut',25.13,22.96,-29.62,0xf3f5ff],
      ['Vega',25.04,18.62,38.78,0xdde8ff],['Pollux',33.78,7.76,28.03,0xffc27e],
      ['Arcturus',36.70,14.26,19.18,0xffa553],['Capella',42.92,5.28,46.00,0xffd38d],
      ['Aldebaran',65.3,4.60,16.51,0xffa05c],['Regulus',79.3,10.14,11.97,0xdde8ff],
      ['Spica',250,13.42,-11.16,0xc9dcff],['Polaris',447,2.53,89.26,0xffe5b3],
      ['Antares',550,16.49,-26.43,0xff7048],['Betelgeuse',548,5.92,7.41,0xff7b4c],
      ['Canopus',310,6.40,-52.70,0xffe5c4],['Rigel',860,5.24,-8.20,0xc5d9ff],
      ['Deneb',2615,20.69,45.28,0xe0eaff],['Alnilam',2000,5.60,-1.20,0xc8ddff],
      ['Alnitak',1260,5.68,-1.94,0xc7dcff],['Mintaka',1200,5.53,-0.30,0xd6e4ff]
    ];
    const positions = new Float32Array(data.length * 3);
    const colors = new Float32Array(data.length * 3);
    for (let i = 0; i < data.length; i++) {
      const d = data[i], ra = d[2] * Math.PI / 12, dec = d[3] * Math.PI / 180;
      const center = V3(Math.cos(dec)*Math.cos(ra), Math.sin(dec), Math.cos(dec)*Math.sin(ra)).multiplyScalar(d[1] * LYS);
      const c = new THREE.Color(d[4]);
      positions.set([center.x,center.y,center.z],i*3); colors.set([c.r,c.g,c.b],i*3);
      catalogStars.push({ name:d[0], r:worldSize(6.96e7), center:center, isStar:true, catalogOnly:true, distanceLy:d[1] });
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.BufferAttribute(positions,3));
    geometry.setAttribute('color',new THREE.BufferAttribute(colors,3));
    const material = new THREE.PointsMaterial({ size:2.4, sizeAttenuation:false, vertexColors:true, transparent:true, opacity:0.92 });
    starMats.push(material);
    const points = new THREE.Points(geometry,material);
    points.frustumCulled=false;
    track(points,catalogOrigin);
    starLayers.push(points);
  })();

  // ---------- Procedural deep sky ----------
  // These are true 3D volumes and point distributions at real sky positions
  // and distances. No photographic nebula textures or camera-facing cards.
  const deepSkyRenderer=new window.GodmanDeepSkyRenderer(THREE),deepSkyObjects=[];
  const deepSkyViewport=new THREE.Vector2();
  const milkyWayCredit=document.getElementById('milkyWayCredit');
  let deepSkyVisibility=0;
  // A single GPU batch supplies a sparse extragalactic background. It follows
  // the observer position, so deep space continues naturally without a visible
  // rectangular wall or a reachable end-of-universe shell.
  const cosmicBackdrop=deepSkyRenderer.createCosmicBackdrop({count:145000,radius:worldSize(5e22),seed:0x5a17c9e3});
  scene.add(cosmicBackdrop);
  function deepSkyPosition(raDeg,decDeg,distanceLy){
    const ra=raDeg*Math.PI/180,dec=decDeg*Math.PI/180;
    return V3(Math.cos(dec)*Math.cos(ra),Math.sin(dec),Math.cos(dec)*Math.sin(ra)).multiplyScalar(distanceLy*LYS);
  }
  function addNebula(spec){
    spec.center=deepSkyPosition(spec.ra,spec.dec,spec.distanceLy);spec.radius*=LYS;
    const body=deepSkyRenderer.createNebula(spec,track);deepSkyObjects.push(body);return body;
  }
  function addStarCluster(spec){
    spec.center=deepSkyPosition(spec.ra,spec.dec,spec.distanceLy);spec.radius*=LYS;
    const body=deepSkyRenderer.createCluster(spec,track);deepSkyObjects.push(body);return body;
  }
  function addGalaxy(spec){
    if(spec.planetsPerStar==null)spec.planetsPerStar=3;
    if(!spec.estimatedStars)spec.estimatedStars=Math.round((2e9+Math.pow(spec.radius/52000,2)*7.5e10)/1e8)*1e8;
    spec.center=deepSkyPosition(spec.ra,spec.dec,spec.distanceLy);spec.radius*=LYS;
    const body=deepSkyRenderer.createGalaxy(spec,track);deepSkyObjects.push(body);return body;
  }
  addNebula({name:'Orion Nebula',aliases:['M42','NGC 1976','stellar nursery'],ra:83.8208,dec:-5.3911,distanceLy:1500,radius:6.5,
    colorA:0xd64b42,colorB:0x79bfff,dustColor:0x09070c,seed:11.2,mode:0,source:'NASA Hubble'});
  addNebula({name:'Carina Nebula',aliases:['NGC 3372','Eta Carinae Nebula','stellar nursery'],ra:161.0,dec:-59.8833,distanceLy:7500,radius:150,
    colorA:0xc84235,colorB:0x6ca9ff,dustColor:0x080609,seed:27.8,mode:0,source:'NASA Hubble'});
  addNebula({name:'Lagoon Nebula',aliases:['M8','Messier 8','emission nebula'],ra:270.904,dec:-24.386,distanceLy:5200,radius:55,
    colorA:0xe15b60,colorB:0x73a9ff,dustColor:0x09070b,seed:42.5,mode:0,source:'NASA Hubble'});
  addNebula({name:'Eagle Nebula',aliases:['M16','Messier 16','Pillars of Creation'],ra:274.7,dec:-13.8067,distanceLy:7000,radius:35,
    colorA:0xb46c43,colorB:0x69b6a8,dustColor:0x070806,seed:63.1,mode:0,source:'NASA Hubble'});
  addNebula({name:'Crab Nebula',aliases:['M1','Messier 1','supernova remnant','pulsar'],ra:83.6331,dec:22.0145,distanceLy:6500,radius:3,
    bodyType:'SUPERNOVA REMNANT',colorA:0xea6943,colorB:0x75bfff,dustColor:0x08060a,seed:88.4,mode:2,source:'NASA Hubble'});
  addNebula({name:'Helix Nebula',aliases:['NGC 7293','planetary nebula','dying star'],ra:337.4106,dec:-20.8372,distanceLy:650,radius:1.5,
    bodyType:'PLANETARY NEBULA',colorA:0xe55b47,colorB:0x53c9c4,dustColor:0x06090a,seed:105.7,mode:1,source:'NASA Hubble'});
  addStarCluster({name:'Pleiades',aliases:['M45','Seven Sisters','open cluster'],ra:56.75,dec:24.1167,distanceLy:445,radius:6,
    bodyType:'OPEN STAR CLUSTER',count:1000,seed:145,warm:0xffd2b0,cool:0xaacfff,source:'NASA Hubble'});
  addStarCluster({name:'Omega Centauri',aliases:['NGC 5139','Caldwell 80','globular cluster'],ra:201.7065,dec:-47.4924,distanceLy:17700,radius:75,
    bodyType:'GLOBULAR CLUSTER',count:1800,seed:5139,warm:0xffb68d,cool:0xc9dcff,globular:true,source:'NASA Hubble'});

  // ===== THE MILKY WAY — the Solar System begins inside this structure =====
  // Current estimates span roughly 100–400 billion physical stars. Rendering
  // every one is neither visible nor practical, so 12 million deterministic
  // stellar samples reproduce the disk, bar, bulge, arms, dust and thickness.
  // A 1.35m resident subset is used from within the disk; a denser population
  // streams only after the player leaves far enough to see the whole silhouette.
  const milkyToSun=blackhole.center.clone().multiplyScalar(-1).normalize();
  const milkyNormal=new THREE.Vector3(0,1,0).cross(milkyToSun).normalize();
  // Local +X is the measured Galactic-centre-to-Sun line and local +Y is the
  // disk normal. This fixes the bar's observed angle relative to the Sun.
  const milkySide=new THREE.Vector3().crossVectors(milkyToSun,milkyNormal).normalize();
  const milkyQuaternion=new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(milkyToSun,milkyNormal,milkySide));
  // The navigable galaxy keeps its catalogue positions. Its faint disk
  // light is integrated along each view ray in galactic space.
  const MILKY_SAMPLE_COUNT=12000000;
  const milkyWay=deepSkyRenderer.createGalaxy({
    name:'Milky Way Galaxy',aliases:['Milky Way','our galaxy','home galaxy'],center:blackhole.center.clone(),
    distanceLy:26670,radius:52000*LYS,bodyType:'BARRED SPIRAL GALAXY',count:MILKY_SAMPLE_COUNT,
    initialCount:120000,estimatedStars:200000000000,planetsPerStar:5.5,homeGalaxy:true,
    arms:4,twist:6.15,thickness:.012,ellipticity:1,bulgeFraction:.14,bulgeHeight:.34,barStrength:.9,seed:1001,
    haloFraction:.03,barLength:.314,barAngle:29*Math.PI/180,diskScale:.15,thinScaleHeight:.0176,thickScaleHeight:.0535,
    quaternion:milkyQuaternion,core:0xd7ac7c,arm:0x869bbf,dust:0x351b22,brightness:.36,
    panoramaUrl:'assets/sky/milky-way-eso.webp',source:'NASA / ESA estimate'
  },track);
  deepSkyObjects.push(milkyWay);

  // ===== REAL GALAXIES at their true distances =====
  // Each galaxy is a navigable 3D stellar distribution with spiral structure,
  // a central bulge, dust lanes and measurable thickness—not a billboard.
  addGalaxy({name:'Large Magellanic Cloud',aliases:['LMC','Milky Way satellite galaxy'],ra:80.8942,dec:-69.7561,distanceLy:163000,radius:7000,
    bodyType:'IRREGULAR GALAXY',count:420000,arms:3,twist:2.3,thickness:.12,ellipticity:.78,bulgeFraction:.08,seed:163,rotationX:.58,rotationZ:-.31,core:0xffc59d,arm:0x9fc8ff,source:'NASA'});
  addGalaxy({name:'Small Magellanic Cloud',aliases:['SMC','Milky Way satellite galaxy'],ra:13.1583,dec:-72.8003,distanceLy:200000,radius:3500,
    bodyType:'DWARF GALAXY',count:250000,arms:2,twist:1.7,thickness:.18,ellipticity:.62,bulgeFraction:.12,seed:200,rotationX:-.42,rotationZ:.73,core:0xffcfaa,arm:0x9dbfff,source:'NASA'});
  addGalaxy({name:'Andromeda Galaxy',aliases:['M31','Messier 31','NGC 224','nearest major galaxy'],ra:10.6847,dec:41.269,distanceLy:2500000,radius:130000,
    count:900000,arms:4,twist:6.2,thickness:.026,ellipticity:.9,bulgeFraction:.25,seed:31,rotationX:1.34,rotationZ:.66,core:0xffd3a0,arm:0xa9c9ff,source:'NASA Hubble'});
  addGalaxy({name:'Triangulum Galaxy',aliases:['M33','Messier 33','NGC 598'],ra:23.4621,dec:30.6602,distanceLy:3000000,radius:30000,
    count:650000,arms:3,twist:7.1,thickness:.035,ellipticity:.96,bulgeFraction:.1,seed:33,rotationX:.94,rotationZ:.4,core:0xffc58d,arm:0x8fc4ff,source:'NASA Hubble'});
  addGalaxy({name:'Sculptor Galaxy',aliases:['NGC 253','Silver Coin Galaxy'],ra:11.888,dec:-25.2882,distanceLy:11400000,radius:45000,
    count:480000,arms:4,twist:6.8,thickness:.03,ellipticity:.88,bulgeFraction:.2,seed:253,rotationX:1.22,rotationZ:-.28,core:0xffc98e,arm:0x9fc1e8,source:'NASA'});
  addGalaxy({name:"Bode's Galaxy",aliases:['M81','Messier 81','NGC 3031'],ra:148.8882,dec:69.0653,distanceLy:12000000,radius:45000,
    count:500000,arms:3,twist:6.4,thickness:.027,ellipticity:.92,bulgeFraction:.24,seed:81,rotationX:1.03,rotationZ:.5,core:0xffd0a0,arm:0xa9c7ef,source:'NASA Hubble'});

  // Ninety-three additional galaxies bring the navigable total to 100. They
  // follow filament-like sightlines and logarithmic distance layers instead of
  // occupying a spherical boundary. Each contains a deterministic million-
  // scale stellar catalogue but begins with a 512-point distant LOD.
  (function buildDeepFieldGalaxies(){
    let state=0x6d2b79f5;
    const random=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};
    const filamentDirections=[];
    for(let f=0;f<12;f++){
      const ra=(f*137.507764+random()*18)%360;
      const dec=Math.asin(random()*1.7-.85)*180/Math.PI;
      filamentDirections.push([ra,dec]);
    }
    const kinds=['SPIRAL GALAXY','BARRED SPIRAL GALAXY','ELLIPTICAL GALAXY','DWARF GALAXY'];
    for(let i=0;i<93;i++){
      const filament=i%filamentDirections.length,layer=Math.floor(i/filamentDirections.length);
      const base=filamentDirections[filament];
      const ra=(base[0]+(random()-.5)*(7+layer*1.8)+360)%360;
      const dec=Math.max(-84,Math.min(84,base[1]+(random()-.5)*(5+layer*1.5)));
      const distanceLy=1.6e7*Math.pow(2.08,layer)*(0.82+random()*.36);
      const radius=7000+Math.pow(random(),.58)*125000;
      const estimatedStars=Math.round((2e9+Math.pow(radius/52000,2)*7.5e10)/1e8)*1e8;
      const samples=Math.round(140000+random()*860000);
      const kind=kinds[Math.min(kinds.length-1,Math.floor(random()*kinds.length))];
      addGalaxy({name:'Deep Field G-'+String(i+1).padStart(3,'0'),aliases:['GDF-'+String(i+1).padStart(3,'0'),'deep field galaxy'],
        ra:ra,dec:dec,distanceLy:distanceLy,radius:radius,bodyType:kind,count:samples,initialCount:512,
        estimatedStars:estimatedStars,planetsPerStar:3,arms:kind==='ELLIPTICAL GALAXY'?2:2+Math.floor(random()*4),
        twist:kind==='ELLIPTICAL GALAXY'?1.2:4.8+random()*3.4,thickness:kind==='DWARF GALAXY'?.11:.018+random()*.035,
        ellipticity:kind==='ELLIPTICAL GALAXY'?.62+random()*.24:.86+random()*.13,
        bulgeFraction:kind==='ELLIPTICAL GALAXY'?.58:.08+random()*.24,bulgeHeight:kind==='ELLIPTICAL GALAXY'?.82:.42,
        barStrength:kind==='BARRED SPIRAL GALAXY'?.72:0,
        seed:1700+i*31,rotationX:random()*Math.PI,rotationY:random()*Math.PI,rotationZ:random()*Math.PI,
        core:random()>.45?0xffc893:0xffe0bd,arm:random()>.45?0x9fc5ff:0xc1d3ff,dust:0x443b43,
        source:'Procedural cosmological catalogue'});
    }
  })();

  // Every sampled Milky Way star has a stable numbered identity.  A single
  // eight-world mesh pool is expanded only near the selected/nearest sample;
  // far away, those meshes leave the scene, physics and finder entirely.
  const streamedSystemCenter=V3(.31,.18,-.93).normalize().multiplyScalar(18*LYS);
  const streamedStar=addStar({name:'MW-00000001',bodyType:'NUMBERED MILKY WAY STAR',r:5.8e7,g:250,
    center:streamedSystemCenter,tex:sun.tex,temperature:5450,luminosity:.72,
    glowInner:'rgba(255,235,190,1)',glowMid:'rgba(255,165,80,.38)'});
  streamedStar.searchAliases=['generated star','numbered star','milky way sample','procedural system'];
  streamedStar.archiveData={source:'Milky Way deterministic stellar catalogue',planets:'3–8 when approached'};
  const streamedPalette=[
    rocky('#6d5548',['#8b6b58','#433a37','#a17c62'],26,null,32),
    rocky('#536c69',['#76918a','#304a48','#9aa99d'],34,null,36),
    rocky('#836b4d',['#b59769','#4d4038','#c2a576'],31,null,34),
    banded(['#93836c','#665c52','#b3a087','#514b48'],null),
    rocky('#625c70',['#8a8298','#393442','#aaa1b8'],29,null,34),
    banded(['#8b704f','#c59a63','#584634','#e0bd86'],null),
    rocky('#596b76',['#7e96a2','#34444e','#a7b5bc'],36,null,36),
    banded(['#756579','#a68baa','#4c414f','#c0a8bd'],null)
  ];
  const streamedPlanets=[];
  for(let i=0;i<8;i++){
    const planet=addPlanet({name:'MW-00000001 '+String.fromCharCode(98+i),bodyType:'STREAMED PROCEDURAL PLANET',
      r:RE,g:9.2,center:orbitPos(streamedStar.center,(.28+i*.38)*AU,i*47,2+i*.7),tex:streamedPalette[i],
      bump:i!==3&&i!==5,props:i===3||i===5?'giant':'rocky',propColor:0x74685c});
    planet.searchAliases=['generated planet','procedural planet','streamed planet'];
    streamedPlanets.push(planet);
  }
  setMotion(streamedStar,620);
  for(let i=0;i<streamedPlanets.length;i++)setMotion(streamedPlanets[i],18+i*3,streamedStar,80+i*150,(.28+i*.38)*AU,i*47,2+i*.7);
  const streamedOrbitMaterial=new THREE.LineBasicMaterial({color:0x526783,transparent:true,opacity:.34,depthWrite:false});
  function refreshStreamedOrbitLine(planet){
    const pts=[],R=planet.orbit.R,inc=planet.orbit.inc;
    for(let j=0;j<160;j++){
      const a=j/160*Math.PI*2;
      pts.push(V3(R*Math.cos(a),R*Math.sin(a)*Math.sin(inc),R*Math.sin(a)*Math.cos(inc)));
    }
    const old=planet.streamedOrbitLine.geometry;
    planet.streamedOrbitLine.geometry=new THREE.BufferGeometry().setFromPoints(pts);
    if(old)old.dispose();
  }
  for(const planet of streamedPlanets){
    const line=new THREE.LineLoop(new THREE.BufferGeometry(),streamedOrbitMaterial);
    line.userData.universeOrbitGuide=true;line.visible=!universeAnnotationsHidden;orbitGuides.push(line);
    line.frustumCulled=true;planet.streamedOrbitLine=line;refreshStreamedOrbitLine(planet);track(line,streamedStar.center);
  }
  const milkyInverseQuaternion=milkyQuaternion.clone().invert();
  const streamedLocal=new THREE.Vector3(),streamedCandidate=new THREE.Vector3(),streamedBest=new THREE.Vector3();
  let streamedCellKey='initial',streamedLastCheck=-99,streamedConfiguredKey='',streamedPlanetCount=0;
  function cellHash(x,y,z,salt){
    let n=(Math.imul(x,73856093)^Math.imul(y,19349663)^Math.imul(z,83492791)^Math.imul(salt||1,2654435761))|0;
    n=Math.imul(n^(n>>>15),2246822519);n=Math.imul(n^(n>>>13),3266489917);return ((n^(n>>>16))>>>0)/4294967296;
  }
  function setStreamedPlanetActive(planet,active){
    if(active===planet.streamedActive)return;
    if(active){
      planets.push(planet);
      for(const entry of planet.streamedRenderEntries){renderObjs.push(entry);scene.add(entry.o);}
      labels.push(planet.labelEntry);planet.streamedActive=true;
    }else{
      planet.streamedRenderEntries=[];
      for(let i=renderObjs.length-1;i>=0;i--)if(renderObjs[i].w===planet.center||renderObjs[i].o===planet.labelEntry.spr||renderObjs[i].o===planet.streamedOrbitLine){
        planet.streamedRenderEntries.push(renderObjs[i]);scene.remove(renderObjs[i].o);renderObjs.splice(i,1);
      }
      for(let i=labels.length-1;i>=0;i--)if(labels[i].body===planet)labels.splice(i,1);
      const index=planets.indexOf(planet);if(index>=0)planets.splice(index,1);
      planet.streamedActive=false;
    }
  }
  for(const planet of streamedPlanets){planet.streamedActive=true;planet.streamedRenderEntries=[];setStreamedPlanetActive(planet,false);}
  function configureStreamedPlanets(systemNumber,key){
    const a=systemNumber|0,b=(systemNumber*31)|0,c=(systemNumber*131)|0;
    streamedPlanetCount=3+Math.floor(cellHash(a,b,c,101)*6);
    for(let i=0;i<streamedPlanets.length;i++){
      const planet=streamedPlanets[i],active=i<streamedPlanetCount;
      if(!active){setStreamedPlanetActive(planet,false);continue;}
      const giant=cellHash(a,b,c,130+i)>.72;
      const radiusEarth=giant?4.2+cellHash(a,b,c,150+i)*8.4:.38+Math.pow(cellHash(a,b,c,160+i),.72)*2.25;
      const orbitAu=.24+i*.43+cellHash(a,b,c,180+i)*.22;
      const angle=cellHash(a,b,c,210+i)*Math.PI*2,inc=(cellHash(a,b,c,240+i)-.5)*.18;
      if(planetGround.body===planet)planetGround.clear();
      planet.terrainType=giant?'cloud':null;
      planet.props=giant?'giant':'rocky';
      if(planet._baseTerrainPositions){
        planet.mesh.geometry.dispose();
        planet.mesh.geometry=new THREE.SphereGeometry(earth.r,64,40);
      }
      const material=planet.mesh.material;
      const palettes=giant?[3,5,7]:[0,1,2,4,6];
      if(planet.privateSurface){planet.tex.dispose();planet.privateSurface=false;}
      planet.tex=streamedPalette[palettes[Math.floor(cellHash(a,b,c,290+i)*palettes.length)%palettes.length]];
      material.map=planet.tex;material.normalMap=null;material.bumpMap=giant?null:planet.tex;
      if(material.emissiveMap){material.emissiveMap.dispose();material.emissiveMap=null;material.emissive.setHex(0);}
      planet.reliefPending=!giant;planet.bump=!giant;material.needsUpdate=true;
      planet._imgData=undefined;planet.craters=null;planet._baseTerrainPositions=null;
      planet.r=radiusEarth*earth.r;planet.g=(giant?13:5.5)+cellHash(a,b,c,270+i)*12;
      planet.soi=planet.r*7;planet.mesh.scale.setScalar(radiusEarth);
      planet.mesh.material.color.setHSL(cellHash(a,b,c,300+i),.18+.38*cellHash(a,b,c,320+i),.62+.2*cellHash(a,b,c,340+i));
      planet.name=streamedStar.name+' '+String.fromCharCode(98+i);planet.labelEntry.r=planet.r;
      planet.orbit.R=orbitAu*AU;planet.orbit.ang=angle;planet.orbit.inc=inc;
      planet.orbit.w=Math.PI*2/((70+Math.pow(orbitAu,1.5)*365)*DAY);
      refreshStreamedOrbitLine(planet);
      // Place the initial frame with the same radian-space equation used by
      // the orbit update below. The former degree conversion multiplied the
      // inclination by PI and made planets jump when their first frame ran.
      planet.center.set(
        streamedStar.center.x+planet.orbit.R*Math.cos(angle),
        streamedStar.center.y+planet.orbit.R*Math.sin(angle)*Math.sin(inc),
        streamedStar.center.z+planet.orbit.R*Math.sin(angle)*Math.cos(inc));
      planet.prevCenter.copy(planet.center);
      planet.archiveData={source:'Deterministic on-approach generation',host:streamedStar.name,system:key,index:i+1};
      planet.labelEntry.w.copy(planet.center).addScaledVector(planet.spinAxis,planet.r*1.8);
      preparePlanetAppearance(planet);
      setStreamedPlanetActive(planet,true);
    }
    streamedStar.archiveData={source:'Milky Way deterministic stellar catalogue',planets:streamedPlanetCount,system:key};
    streamedConfiguredKey=key;
    toast(streamedPlanetCount+'-planet system resolved around '+streamedStar.name);
  }
  function unloadStreamedPlanets(){
    if(streamedPlanets.includes(target)){
      target=null;document.getElementById('targetBanner').style.display='none';
    }
    for(const planet of streamedPlanets)setStreamedPlanetActive(planet,false);
    streamedPlanetCount=0;streamedConfiguredKey='';
  }
  function setStreamedStarLocation(center,name,systemNumber,key){
    unloadStreamedPlanets();streamedCellKey=key;
    streamedStar.center.copy(center);streamedStar.prevCenter.copy(center);streamedStar.name=name;
    streamedStar.archiveData={source:'Milky Way deterministic stellar catalogue',planets:'3–8 when approached',system:key};
    if(streamedStar.labelEntry)streamedStar.labelEntry.w.copy(streamedStar.center).addScaledVector(streamedStar.spinAxis,streamedStar.r*1.8);
    streamedStar.streamedSystemNumber=systemNumber;
  }
  // CPU twin of the Milky Way vertex shader.  It lets the finder turn a GPU
  // point id into an exact navigable location without creating an object for
  // every one of the 12 million addressable samples.
  function milkySamplePosition(sampleId,out){
    const fract=n=>n-Math.floor(n),seed=1001;
    const mix32=value=>{let x=value>>>0;x=Math.imul(x^(x>>>16),0x7feb352d);x=Math.imul(x^(x>>>15),0x846ca68b);return (x^(x>>>16))>>>0;};
    const id=Math.max(1,Math.min(MILKY_SAMPLE_COUNT,sampleId|0)),salts=[0x9e3779b9,0x243f6a88,0xb7e15162,0xdeadbeef];
    const randomSeed=salts.map(s=>(mix32(id^s)&0xffff)/65535);
    const h=salt=>{
      let x=fract(randomSeed[0]+salt*.1031+seed*.0013),y=fract(randomSeed[1]+salt*.11369+seed*.0017);
      let z=fract(randomSeed[2]+salt*.13787+seed*.0019),w=fract(randomSeed[3]+salt*.09987+seed*.0023);
      const d=x*(w+33.33)+y*(z+33.33)+z*(x+33.33)+w*(y+33.33);x+=d;y+=d;z+=d;w+=d;
      return fract((x+y)*(z+w));
    };
    const bell=n=>h(n)+h(n+17.7)+h(n+39.1)+h(n+91.3)-2;
    const smooth=(a,b,x)=>{x=Math.max(0,Math.min(1,(x-a)/(b-a)));return x*x*(3-2*x);};
    let x,y,z,radial;const selector=h(.731);
    if(selector<.03){
      const haloU=Math.max(.018,1-h(2.1));radial=Math.min(1.42,.115*Math.pow(haloU,-1.25));
      const az=h(5.3)*Math.PI*2,cy=h(8.7)*2-1,sy=Math.sqrt(Math.max(0,1-cy*cy));
      x=Math.cos(az)*sy*radial;y=cy*.68*radial;z=Math.sin(az)*sy*radial;
    }else if(selector<.14){
      radial=Math.pow(h(2.1),2.45)*.36;const az=h(5.3)*Math.PI*2,cy=h(8.7)*2-1,sy=Math.sqrt(Math.max(0,1-cy*cy));
      const barRadius=Math.pow(h(21),1.72),barAz=h(24)*Math.PI*2,barCy=h(27)*2-1,barSy=Math.sqrt(Math.max(0,1-barCy*barCy));
      const rawX=Math.cos(barAz)*barSy*.314*barRadius,peanut=.032+.046*Math.pow(Math.abs(rawX)/.314,.72);
      const rawY=barCy*peanut*barRadius,rawZ=Math.sin(barAz)*barSy*.314*.27*barRadius;
      const angle=29*Math.PI/180,ca=Math.cos(angle),sa=Math.sin(angle),bx=ca*rawX-sa*rawZ,by=rawY,bz=sa*rawX+ca*rawZ;
      const mix=.9*(.4+.6*(1-barRadius));
      x=Math.cos(az)*sy*radial*(1-mix)+bx*mix;y=cy*.34*radial*(1-mix)+by*mix;z=Math.sin(az)*sy*radial*(1-mix)+bz*mix;
    }else{
      const lane=Math.floor(h(4.8)*4),localArm=h(421)>=.935;
      radial=-Math.log(Math.max(1e-5,h(2.1)*h(3.7)))*.15;
      if(h(503)>=.86)radial=.38+Math.pow(h(509),.78)*.77;
      radial=Math.min(radial,1.18);
      const pitches=[.2234,.2025,.2356,.1885],phases=[.17,1.71,3.34,4.92];
      const phase=phases[lane];
      let armTheta=phase-Math.log(Math.max(.055,radial)/.5)/Math.tan(pitches[lane])+bell(8)*(.055+.040/Math.max(.13,radial));
      armTheta+=.12*Math.sin(radial*22+phase)+.065*Math.sin(radial*47-phase);
      let diffuse=h(61)>=.46+.13*smooth(.13,.30,radial)?1:0;
      if(localArm){radial=.385+Math.pow(h(427),.82)*.285;armTheta=-Math.log(radial/.513)/Math.tan(.2025)+bell(433)*.045;diffuse=0;}
      const theta=armTheta*(1-diffuse)+(h(67)*Math.PI*2)*diffuse;
      const thick=h(193)>=.875,scale=thick?.0535:.0176;
      const flare=1+Math.pow(Math.max(0,(radial-.48)/.62),1.45)*(thick?3:1.55);
      const vertical=(h(197)<.5?-1:1)*(-Math.log(Math.max(.002,h(19))))*scale*flare;
      const warp=Math.pow(Math.max(0,(radial-.52)/.58),1.55)*.044*Math.sin(theta-.38);
      x=Math.cos(theta)*radial;y=vertical+warp;z=Math.sin(theta)*radial;
    }
    return out.set(x,y,z).multiplyScalar(milkyWay.r).applyQuaternion(milkyQuaternion).add(milkyWay.center);
  }
  function materializeMilkySample(sampleId){
    sampleId=Math.max(1,Math.min(MILKY_SAMPLE_COUNT,sampleId|0));
    const name='MW-'+String(sampleId).padStart(8,'0'),center=milkySamplePosition(sampleId,new THREE.Vector3());
    setStreamedStarLocation(center,name,sampleId,'sample:'+sampleId);return streamedStar;
  }
  function updateStreamedMilkySystem(now){
    const distanceToStream=pos.distanceTo(streamedStar.center);
    const approachInterval=(target===streamedStar||distanceToStream<50*AU)?.12:1.25;
    if(now-streamedLastCheck<approachInterval)return;streamedLastCheck=now;
    const planetLocked=streamedPlanets.includes(target);
    if((distanceToStream<=10*AU||planetLocked)&&!streamedConfiguredKey)
      configureStreamedPlanets(streamedStar.streamedSystemNumber||1,streamedCellKey);
    else if(distanceToStream>=20*AU&&streamedConfiguredKey)unloadStreamedPlanets();
    if(target===streamedStar||planetLocked||distanceToStream<80*LYS)return;
    streamedLocal.copy(pos).sub(milkyWay.center).applyQuaternion(milkyInverseQuaternion);
    const galaxyRadius=milkyWay.r,radial=Math.hypot(streamedLocal.x,streamedLocal.z)/galaxyRadius;
    if(radial>1.03||Math.abs(streamedLocal.y)>galaxyRadius*.055)return;
    const cellSize=24*LYS,cx=Math.floor(streamedLocal.x/cellSize),cy=Math.floor(streamedLocal.y/cellSize),cz=Math.floor(streamedLocal.z/cellSize);
    let bestDistance=Infinity,bx=0,by=0,bz=0,found=false;
    for(let x=cx-2;x<=cx+2;x++)for(let y=cy-2;y<=cy+2;y++)for(let z=cz-2;z<=cz+2;z++){
      const occupancy=.2+.34*Math.max(0,1-radial);
      if(cellHash(x,y,z,7)>occupancy)continue;
      streamedCandidate.set((x+cellHash(x,y,z,11))*cellSize,(y+cellHash(x,y,z,13))*cellSize,(z+cellHash(x,y,z,17))*cellSize);
      const rr=Math.hypot(streamedCandidate.x,streamedCandidate.z)/galaxyRadius;
      const halfThickness=galaxyRadius*(.008+.012*Math.max(0,1-rr));
      if(rr>1||Math.abs(streamedCandidate.y)>halfThickness)continue;
      const distance=streamedCandidate.distanceToSquared(streamedLocal);
      if(distance<bestDistance){bestDistance=distance;streamedBest.copy(streamedCandidate);bx=x;by=y;bz=z;found=true;}
    }
    if(!found)return;
    const key=bx+':'+by+':'+bz;if(key===streamedCellKey)return;streamedCellKey=key;
    const systemNumber=(Math.abs(Math.imul(bx,961748927)^Math.imul(by,982451653)^Math.imul(bz,776531419))%999999)+1;
    const systemName='MW-'+String(systemNumber).padStart(8,'0');
    streamedBest.applyQuaternion(milkyQuaternion).add(milkyWay.center);
    setStreamedStarLocation(streamedBest,systemName,systemNumber,key);
  }

  // ---------- Real NASA-derived textures (async, graceful fallback) ----------
  function installEarthNight(texture) {
    texture.encoding = THREE.sRGBEncoding;
    texture.wrapS = THREE.RepeatWrapping;
    texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    if (!earth.nightMesh) {
      const mat = new THREE.ShaderMaterial({
        uniforms: { cityMap:{value:texture}, sunDirection:{value:new THREE.Vector3(-1,0,0)}, intensity:{value:0.9} },
        vertexShader: '#include <common>\n#include <logdepthbuf_pars_vertex>\nvarying vec3 vNormal; varying vec2 vUvNight;\nvoid main(){ vNormal=normalize(mat3(modelMatrix)*normal); vUvNight=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);\n#include <logdepthbuf_vertex>\n}',
        fragmentShader: '#include <common>\n#include <logdepthbuf_pars_fragment>\nuniform sampler2D cityMap; uniform vec3 sunDirection; uniform float intensity; varying vec3 vNormal; varying vec2 vUvNight;\nvoid main(){\n#include <logdepthbuf_fragment>\nvec3 n=normalize(vNormal); float night=smoothstep(0.18,-0.28,dot(n,normalize(sunDirection))); vec3 city=texture2D(cityMap,vUvNight).rgb; float a=max(city.r,max(city.g,city.b))*night*intensity; if(a<0.008) discard; gl_FragColor=vec4(city*night*intensity,a);}',
        transparent:true, blending:THREE.AdditiveBlending, depthWrite:false
      });
      const mesh = new THREE.Mesh(new THREE.SphereGeometry(earth.r*1.003,80,52),mat);
      mesh.renderOrder=2;
      track(mesh,earth.center);
      earth.nightMesh=mesh; earth.nightMat=mat;
    } else {
      earth.nightMat.uniforms.cityMap.value=texture;
    }
  }
  let pendingPlanetTextures=0;
  function tryRealTexture(p, url, kind, onReady) {
    const img = new Image();
    pendingPlanetTextures++;
    let settled=false,timeout;
    const finish=()=>{
      if(settled)return;
      settled=true;clearTimeout(timeout);img.onload=img.onerror=null;
      pendingPlanetTextures--;onReady?.();
    };
    // External maps are optional. Commit the bundled procedural surface if
    // the host stalls, so a late response cannot replace it during play.
    if(/^https?:/.test(url))timeout=setTimeout(finish,20000);
    img.crossOrigin = 'anonymous';
    img.onload = async function () {
      try {
        const cw = Math.min(img.width >= 2048 ? 2048 : 1024, 2048);
        const c = document.createElement('canvas');
        c.width = cw; c.height = cw / 2;
        const x = c.getContext('2d');
        x.drawImage(img, 0, 0, c.width, c.height);
        x.getImageData(0, 0, 1, 1); // CORS taint check
        if (!kind && p.name === 'Earth') {
          const surfacePixels = x.getImageData(0, 0, c.width, c.height);
          p._surfaceData = { d: surfacePixels.data, w: c.width, h: c.height };
          p._imgData = p._surfaceData;
        }
        if (!kind) {
          for (let i = 0; i < 1500; i++) {
            x.globalAlpha = 0.03;
            x.fillStyle = Math.random() > 0.5 ? '#000' : '#fff';
            x.fillRect(Math.random() * c.width, Math.random() * c.height, 2, 2);
          }
          x.globalAlpha = 1;
        }
        const t = new THREE.CanvasTexture(c);
        t.encoding = THREE.sRGBEncoding;
        t.wrapS = THREE.RepeatWrapping;
        t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
        if (kind === 'cloud') {
          p.cloudMesh.material.map = t;
          p.cloudMesh.material.alphaMap = t;
          p.cloudMesh.material.color.set(0xffffff);
          p.cloudMesh.material.needsUpdate = true;
        } else if (kind === 'cloudpng') {
          p.cloudMesh.material.map = t;
          p.cloudMesh.material.alphaMap = null;
          p.cloudMesh.material.color.set(0xffffff);
          p.cloudMesh.material.needsUpdate = true;
        } else if (kind === 'normal') {
          t.encoding = THREE.LinearEncoding;
          p._realNormal = true;
          p.mesh.material.normalMap = t;
          p.mesh.material.normalScale = new THREE.Vector2(1, 1);
          p.mesh.material.needsUpdate = true;
        } else if (kind === 'specular') {
          t.encoding = THREE.LinearEncoding;
          if (p.mesh.material.isMeshStandardMaterial) {
            // The source is a Phong specular mask (white oceans), so invert it
            // into a physically based roughness mask (dark oceans).
            const id=x.getImageData(0,0,c.width,c.height);
            if (p.name === 'Earth') {
              // Keep the original white-ocean mask for coastline collision,
              // swimming and the close-range water surface.
              p._waterData = { d: new Uint8ClampedArray(id.data), w:c.width, h:c.height };
              const width=c.width,height=c.height;
              await earthHydrographyReady;
              earthHydrography?.removeMappedLakes(p._waterData.d,width,height);
              p.coast=window.GodmanTerrainSurface.coastField(p._waterData.d,width,height,p.r);
              if(fullScaleTerrain){
                const coastPixels=new Uint8Array(width*height*4),coastalRange=worldSize(3000);
                for(let i=0;i<p.coast.distance.length;i++){
                  coastPixels[i*4]=Math.round(127.5*(1+THREE.MathUtils.clamp(p.coast.distance[i]/coastalRange,-1,1)));
                  coastPixels[i*4+3]=255;
                }
                const coastTexture=new THREE.DataTexture(coastPixels,width,height);
                coastTexture.wrapS=THREE.RepeatWrapping;
                coastTexture.minFilter=coastTexture.magFilter=THREE.LinearFilter;
                coastTexture.needsUpdate=true;
                earthCoastAtlas.value?.dispose();
                earthCoastAtlas.value=coastTexture;
                earthCoastAtlasReady.value=1;
              }
            }
            for(let i=0;i<id.data.length;i+=4){ id.data[i]=255-id.data[i]; id.data[i+1]=255-id.data[i+1]; id.data[i+2]=255-id.data[i+2]; }
            x.putImageData(id,0,0);
            const roughT=new THREE.CanvasTexture(c);
            roughT.encoding=THREE.LinearEncoding; roughT.wrapS=THREE.RepeatWrapping; roughT.anisotropy=t.anisotropy;
            p.mesh.material.roughnessMap = roughT;
            p.mesh.material.roughness = 0.92;
          } else {
            p.mesh.material.specularMap = t;
            p.mesh.material.specular.setHex(0x667a8a);
            p.mesh.material.shininess = 22;
          }
          p.mesh.material.needsUpdate = true;
        } else if (kind === 'ring') {
          p.ringMesh.material.map = t;
          p.ringMesh.material.needsUpdate = true;
        } else {
          p.tex = t;
          p._imgData = undefined;
          if(p.emissive&&p.mesh.material.uniforms&&p.mesh.material.uniforms.surfaceMap){
            p.mesh.material.uniforms.surfaceMap.value=t;
          }else p.mesh.material.map = t;
          if (!p.emissive) {
            if (!p._realNormal && p !== earth) {
              p.reliefPending=true;
              p.mesh.material.normalMap=null;
              if(p.bump!==false)p.mesh.material.bumpMap=t;
            }
            if (p === earth) {
              try { installEarthNight(nightLights(c)); } catch (e2) {}
            }
          }
          p.mesh.material.needsUpdate = true;
        }
      } catch (e) { /* keep procedural texture */ }
      finally{finish();}
    };
    img.onerror = function () {
      if (!img._retried && /^https?:/.test(url)) {
        img._retried = true;
        img.src = 'https://images.weserv.nl/?url=' + encodeURIComponent(url.replace('https://', ''));
        return;
      }
      try{
        if(!kind&&p===earth&&!earth.nightMesh)installEarthNight(nightLights(earth.tex.image));
      }finally{finish();}
    };
    img.src = url;
  }
  const TXP = 'https://raw.githubusercontent.com/jeromeetienne/threex.planets/master/images/';
  tryRealTexture(sun, TXP + 'sunmap.jpg');
  tryRealTexture(mercury, TXP + 'mercurymap.jpg');
  tryRealTexture(venus, TXP + 'venusmap.jpg');
  // Earth uses local cached 2K maps: fast repeat loads, correct continents,
  // ocean roughness and independent translucent cloud cover. Relief comes
  // from the real displaced geometry; a planet-wide normal map sparkles when
  // viewed from walking distance, so Earth deliberately does not use one.
  // Tiles bake land colours and shore heights. Resolve both inputs once
  // before streaming so a late image cannot invalidate the visible ring.
  let earthSurfaceMapsPending=3;
  const earthSurfaceMapReady=()=>{earthSurfaceMapsPending--;};
  tryRealTexture(earth,'assets/earth/earth_day_2048.jpg',undefined,earthSurfaceMapReady);
  tryRealTexture(earth,'assets/earth/earth_specular_2048.jpg','specular',earthSurfaceMapReady);
  tryRealTexture(earth, 'assets/earth/earth_clouds_1024.png', 'cloudpng',earthSurfaceMapReady);

  // NASA global land elevation, encoded 0–6400 real metres.
  // One stable displaced sphere replaces the previous player-following tiles.
  const EARTH_ELEVATION_MAX = worldMeters(6400);
  // One continuous globe: enough subdivisions to distribute real elevation
  // worldwide without laying a second, flickering surface over the first.
  const earthElevation = {
    data:null,w:4096,h:2048,segW:1920,segH:960,grid:null,
    rugged:null,ruggedW:1024,ruggedH:512,ready:false
  };
  const earthSurfaceCutaway={center:{value:new THREE.Vector3(0,1,0)},chordSq:{value:-1},detail:{value:1}};
  const earthCameraCutaway={value:-1};
  const earthTileMorph={value:0};
  const earthRegionalAnchor={value:new THREE.Vector3()};
  const earthFallbackEye={value:new THREE.Vector3()};
  const earthFallbackBlend={value:0};
  const earthFlightGroundStrength={value:0};
  const earthCoastAtlas={value:null},earthCoastAtlasReady={value:0};
  // Refined terrain marks the pixels it actually draws. Lower-resolution
  // meshes fill every remaining pixel, including through incomplete rings
  // and gaps between surfaces at different heights.
  function setEarthTerrainCoverage(material,layer){
    material.stencilWrite=true;
    material.stencilRef=1;
    material.stencilFunc=layer==='detail'?THREE.AlwaysStencilFunc:THREE.NotEqualStencilFunc;
    material.stencilZPass=layer==='globe'?THREE.KeepStencilOp:THREE.ReplaceStencilOp;
  }
  function configureEarthSurfaceShader(shader,regional){
    if(regional)shader.uniforms.earthRegionalAnchor=earthRegionalAnchor;
    shader.uniforms.earthFallbackEye=earthFallbackEye;
    shader.uniforms.earthFallbackBlend=earthFallbackBlend;
    const inner=worldSize(4700),outer=worldSize(9500);
    shader.vertexShader=shader.vertexShader
      .replace('#include <common>',`#include <common>
        varying vec3 vEarthSurfacePoint;
        uniform vec3 earthFallbackEye;
        uniform float earthFallbackBlend;
        ${regional?'uniform vec3 earthRegionalAnchor;':''}`)
      .replace('#include <begin_vertex>',`#include <begin_vertex>
        vEarthSurfacePoint=position${regional?'+earthRegionalAnchor':''};
        float underTerrain=earthFallbackBlend;
        if(underTerrain>0.){
          float radius=length(vEarthSurfacePoint);
          float reach=1.-smoothstep(${inner.toFixed(1)},${outer.toFixed(1)},distance(earthFallbackEye,vEarthSurfacePoint));
          float drop=max(0.,radius-length(earthFallbackEye)+6.)*reach*underTerrain;
          vec3 shift=vEarthSurfacePoint*(drop/radius);
          transformed-=shift;
          vEarthSurfacePoint-=shift;
        }`);
    // A camera can be inside a coarse triangle even when its collision
    // surface is clear. Let the nearby underside fill uncovered pixels.
    // Reject the far hemisphere so this does not fill the sky or craters.
    shader.fragmentShader=shader.fragmentShader
      .replace('#include <common>',`#include <common>
        varying vec3 vEarthSurfacePoint;
        uniform vec3 earthFallbackEye;`)
      .replace('#include <clipping_planes_fragment>',`#include <clipping_planes_fragment>
        if(!gl_FrontFacing&&dot(vEarthSurfacePoint-earthFallbackEye,earthFallbackEye)>0.)discard;
        if(!gl_FrontFacing&&distance(vEarthSurfacePoint,earthFallbackEye)>${outer.toFixed(1)})discard;`)
      .replace('#include <normal_fragment_begin>',`#include <normal_fragment_begin>
        if(!gl_FrontFacing)normal=-normal;`);
    if(!fullScaleTerrain)return;
    shader.uniforms.earthGroundDetail=earthGroundDetail;
    shader.uniforms.earthTilePlanetInverse=earthTilePlanetInverse;
    shader.uniforms.earthFlightGroundStrength=earthFlightGroundStrength;
    shader.uniforms.earthFlightRadius={value:earth.r};
    shader.uniforms.earthCoastAtlas=earthCoastAtlas;
    shader.uniforms.earthCoastAtlasReady=earthCoastAtlasReady;
    shader.fragmentShader=shader.fragmentShader
      .replace('#include <common>',`#include <common>
        uniform sampler2D earthGroundDetail;
        uniform sampler2D earthCoastAtlas;
        uniform mat3 earthTilePlanetInverse;
        uniform float earthFlightGroundStrength,earthFlightRadius,earthCoastAtlasReady;
        ${window.GodmanEarthGround.landscapeGLSL}
        ${window.GodmanEarthGround.flightDetailGLSL}`)
      .replace('#include <roughnessmap_fragment>',`#include <roughnessmap_fragment>
        float earthFlightBlend=earthFlightGroundStrength*(1.-smoothstep(55000.,150000.,length(vViewPosition)));
        if(earthFlightBlend>0.){
          vec4 flightGround=vec4(vEarthSurfacePoint,length(vEarthSurfacePoint)-earthFlightRadius);
          float land=smoothstep(0.,35.,flightGround.w);
          #ifdef USE_ROUGHNESSMAP
            land=max(land,smoothstep(.49,.68,roughnessFactor));
          #endif
          vec3 regionalNormal=earthTilePlanetInverse*inverseTransformDirection(normalize(vNormal),viewMatrix);
          vec3 radial=normalize(flightGround.xyz);
          vec3 region=earthTerrainRegion(flightGround.xyz,radial);
          vec3 surface=earthFlightAlbedo(diffuseColor.rgb,flightGround,land,regionalNormal,region);
          if(earthCoastAtlasReady>.5){
            vec2 coastUV=vec2(fract(atan(radial.z,-radial.x)/6.2831853),acos(clamp(radial.y,-1.,1.))/3.14159265);
            float coast=texture2D(earthCoastAtlas,coastUV).r*2.-1.;
            float tropical=1.-smoothstep(.27,.57,abs(radial.y));
            vec3 ocean=mix(vec3(.018,.092,.145),vec3(.012,.142,.21),tropical);
            vec3 shelf=mix(vec3(.044,.225,.20),vec3(.055,.48,.40),tropical);
            vec3 sea=mix(ocean,shelf,smoothstep(-.10,-.008,coast)*.65);
            float facing=abs(dot(normalize(vNormal),normalize(vViewPosition)));
            sea=mix(sea,vec3(.055,.23,.32),pow(1.-facing,4.)*.42);
            surface=mix(surface,sea,1.-smoothstep(-.012,.003,coast));
          }
          diffuseColor.rgb=mix(diffuseColor.rgb,surface,earthFlightBlend);
        }`);
  }
  setEarthTerrainCoverage(earth.mesh.material,'globe');
  earth.mesh.renderOrder=-10;
  earth.mesh.material.side=THREE.DoubleSide;
  earth.mesh.material.onBeforeCompile=shader=>configureEarthSurfaceShader(shader,false);
  earth.mesh.material.customProgramCacheKey=()=> 'earth-globe-v8';
  earth.mesh.material.needsUpdate=true;
  const EARTH_MOUNTAIN_SITES=[
    {name:'Everest',file:'everest.png',mapLon:86.925,mapLat:27.764,baseLon:86.925,baseLat:27.54,peakLon:86.925,peakLat:27.9881,peakM:8848.86},
    {name:'Aconcagua',file:'aconcagua.png',mapLon:-69.745,mapLat:-32.653,baseLon:-69.48,baseLat:-32.653,peakLon:-70.0109,peakLat:-32.6532,peakM:6961},
    {name:'Denali',file:'denali.png',mapLon:-151.007,mapLat:62.845,baseLon:-151.007,baseLat:62.62,peakLon:-151.0074,peakLat:63.0695,peakM:6190},
    {name:'Kilimanjaro',file:'kilimanjaro.png',mapLon:37.128,mapLat:-3.067,baseLon:36.90,baseLat:-3.067,peakLon:37.3556,peakLat:-3.0674,peakM:5895},
    {name:'Elbrus',file:'elbrus.png',mapLon:42.439,mapLat:43.125,baseLon:42.439,baseLat:42.90,peakLon:42.4392,peakLat:43.3499,peakM:5642},
    {name:'Puncak Jaya',file:'puncak-jaya.png',mapLon:137.384,mapLat:-4.079,baseLon:137.61,baseLat:-4.079,peakLon:137.1583,peakLat:-4.0785,peakM:4884},
    {name:'Mont Blanc',file:'mont-blanc.png',mapLon:6.543,mapLat:45.832,baseLon:6.22,baseLat:45.832,peakLon:6.8652,peakLat:45.8326,peakM:4806}
  ];
  for(const s of EARTH_MOUNTAIN_SITES){
    const lo=(s.peakLon+180)/360*Math.PI*2,la=s.peakLat*Math.PI/180,cl=Math.cos(la);
    s.peakLocal=V3(-Math.cos(lo)*cl,Math.sin(la),Math.sin(lo)*cl).normalize();
    const blo=(s.baseLon+180)/360*Math.PI*2,bla=s.baseLat*Math.PI/180,bcl=Math.cos(bla);
    s.baseLocal=V3(-Math.cos(blo)*bcl,Math.sin(bla),Math.sin(blo)*bcl).normalize();
    s.spanLat=3.6;s.spanLon=3.6/Math.max(.2,Math.cos(bla));
    s.regionCos=Math.cos(worldSize(19600)/earth.r);s.regionInnerCos=Math.cos(worldSize(16500)/earth.r);
    s.data=null;s.summitLift=0;
  }
  const earthMountainPatches=[];
  const earthGlobe={detail:null,orbit:null,sections:[],showSections:false,maxRadius:0,view:new THREE.Vector3(),inverse:new THREE.Quaternion()};
  const earthDetailRoot=new THREE.Group();
  earth.mesh.add(earthDetailRoot);
  const elevationLocalN=new THREE.Vector3(),elevationQ=new THREE.Quaternion();
  const sampleHeight=window.GodmanTerrainSurface.sampleHeight;
  function elevationPixels(image,width,height){
    const canvas=document.createElement('canvas');
    canvas.width=width;canvas.height=height;
    const ctx=canvas.getContext('2d');
    ctx.drawImage(image,0,0,width,height);
    const rgba=ctx.getImageData(0,0,width,height).data;
    const heights=new Uint8Array(width*height);
    for(let i=0;i<heights.length;i++)heights[i]=rgba[i*4];
    return heights;
  }
  function sampleEarthElevationBaseRaster(n){
    if(!earthElevation.data)return 0;
    const theta=Math.acos(Math.max(-1,Math.min(1,n.y)));
    let phi=Math.atan2(n.z,-n.x);if(phi<0)phi+=Math.PI*2;
    return sampleEarthElevationUV(phi/(Math.PI*2),theta/Math.PI);
  }
  function sampleEarthElevationUV(u,v){
    const {data,w,h}=earthElevation;
    return sampleHeight(data,w,h,u*w,v*(h-1),true)*EARTH_ELEVATION_MAX/255;
  }
  function sampleEarthRuggednessLocal(n){
    if(!earthElevation.rugged)return 0;
    const theta=Math.acos(Math.max(-1,Math.min(1,n.y)));
    let phi=Math.atan2(n.z,-n.x);if(phi<0)phi+=Math.PI*2;
    const fx=phi/(Math.PI*2)*earthElevation.ruggedW,fy=theta/Math.PI*(earthElevation.ruggedH-1);
    const x0=Math.floor(fx)%earthElevation.ruggedW,x1=(x0+1)%earthElevation.ruggedW;
    const y0=Math.floor(fy),y1=Math.min(earthElevation.ruggedH-1,y0+1),tx=fx-Math.floor(fx),ty=fy-y0;
    const d=earthElevation.rugged,w=earthElevation.ruggedW;
    return (d[y0*w+x0]*(1-tx)+d[y0*w+x1]*tx)*(1-ty)+(d[y1*w+x0]*(1-tx)+d[y1*w+x1]*tx)*ty;
  }
  function sampleMountainRegionBase(s,n,fallback=sampleEarthElevationBaseRaster(n)){
    if(!s.data)return fallback;
    const lat=Math.asin(Math.max(-1,Math.min(1,n.y)))*180/Math.PI;
    let a=Math.atan2(n.z,-n.x);if(a<0)a+=Math.PI*2;
    const lon=a*180/Math.PI-180;
    let dl=lon-s.mapLon;if(dl>180)dl-=360;if(dl<-180)dl+=360;
    const u=.5+dl/s.spanLon,v=.5-(lat-s.mapLat)/s.spanLat;
    const edge=Math.min(u,1-u,v,1-v);
    if(edge<=0)return fallback;
    const regionWeight=THREE.MathUtils.smoothstep(n.dot(s.baseLocal),s.regionCos,s.regionInnerCos)*
      THREE.MathUtils.smoothstep(edge,0,.065);
    const regional=sampleHeight(s.data,256,256,u*255,v*255,false)*EARTH_ELEVATION_MAX/255;
    return THREE.MathUtils.lerp(fallback,regional,regionWeight);
  }
  function sampleEarthElevationRaster(n,elevation=sampleEarthElevationBaseRaster(n)){
    for(const s of EARTH_MOUNTAIN_SITES)if(s.data&&n.dot(s.baseLocal)>s.regionCos){elevation=sampleMountainRegionBase(s,n,elevation);break;}
    // The source raster is capped at 6400 m. Restore the surveyed summit
    // height only inside each summit's real, kilometre-scale footprint.
    for(const s of EARTH_MOUNTAIN_SITES){
      if(!s.summitLift)continue;
      const dot=Math.max(-1,Math.min(1,n.dot(s.peakLocal)));
      if(dot<.99996)continue;
      const distance=Math.acos(dot)*earth.r/worldFactor;
      elevation+=s.summitLift*Math.exp(-(distance*distance)/(2*700*700));
    }
    return elevation;
  }
  function sampleEarthElevationLocal(n){
    if(!earthElevation.grid)return sampleEarthElevationRaster(n);
    const theta=Math.acos(Math.max(-1,Math.min(1,n.y)));
    let phi=Math.atan2(n.z,-n.x);if(phi<0)phi+=Math.PI*2;
    const fu=Math.min(phi/(Math.PI*2)*earthElevation.segW,earthElevation.segW-1e-7);
    const fv=Math.min(theta/Math.PI*earthElevation.segH,earthElevation.segH-1e-7);
    const i=Math.floor(fu),j=Math.floor(fv),tu=fu-i,tv=fv-j,w=earthElevation.segW+1,g=earthElevation.grid;
    const g00=g[j*w+i],g10=g[j*w+i+1],g01=g[(j+1)*w+i],g11=g[(j+1)*w+i+1];
    return tu>=tv?(1-tu)*g00+(tu-tv)*g10+tv*g11:(1-tv)*g00+(tv-tu)*g01+tu*g11;
  }
  function earthElevationAtWorld(nWorld){
    elevationQ.copy(earth.mesh.quaternion).invert();
    elevationLocalN.copy(nWorld).applyQuaternion(elevationQ).normalize();
    return sampleEarthElevationLocal(elevationLocalN);
  }
  const earthSurfaceEmission=0x0b0b0b,earthSurfaceEmissionIntensity=.13;
  function makeEarthGlobe(step){
    const {segW,segH,grid}=earthElevation;
    const width=segW/step,height=segH/step;
    const geo=new THREE.SphereGeometry(earth.r,width,height),a=geo.attributes.position;
    for(let y=0;y<=height;y++)for(let x=0;x<=width;x++){
      const i=y*(width+1)+x;
      const rr=earth.r+grid[y*step*(segW+1)+x*step];
      const scale=rr/Math.hypot(a.getX(i),a.getY(i),a.getZ(i));
      a.setXYZ(i,a.getX(i)*scale,a.getY(i)*scale,a.getZ(i)*scale);
      earthGlobe.maxRadius=Math.max(earthGlobe.maxRadius,rr);
    }
    geo.computeVertexNormals();geo.computeBoundingSphere();
    return geo;
  }
  function buildStableEarthMountains(){
    const geo=makeEarthGlobe(1);
    earthGlobe.detail=geo;
    earthGlobe.orbit=makeEarthGlobe(5);
    earthGlobe.sections=window.GodmanTerrainSurface.globeSections(THREE,geo,64);
    for(const section of earthGlobe.sections){
      section.mesh=new THREE.Mesh(section.geometry,earth.mesh.material);
      section.mesh.matrixAutoUpdate=false;
      section.mesh.renderOrder=earth.mesh.renderOrder;
      section.mesh.visible=false;
      earth.mesh.add(section.mesh);
    }
    earth.mesh.geometry.dispose();earth.mesh.geometry=geo;
    earth._baseTerrainPositions=null;
    earth.reliefPending=false;
    earth.mesh.material.bumpMap=null;
    earth.mesh.material.normalMap=null;
    earth.mesh.material.emissive.setHex(earthSurfaceEmission);
    earth.mesh.material.emissiveIntensity=earthSurfaceEmissionIntensity;
    earth.mesh.material.needsUpdate=true;
    if(earth.craters&&earth.craters.length){
      for(const cr of earth.craters){cr._earthVertexIndices=null;cr._earthVertexRadius=0;reapplyCraters(earth,cr);}
    }
    // A planet-sized receiver exceeds the precision of the character's tiny
    // shadow frustum and produces crawling stipple (“shadow acne”). Earth keeps
    // normal PBR lighting, but does not cast onto or receive from that map.
    earth.mesh.castShadow=false;
    earth.mesh.receiveShadow=false;
  }
  function updateEarthGlobe(cameraWorld){
    if(!earthGlobe.detail||!earth.mesh.visible)return;
    const radial=earthGlobe.view.copy(cameraWorld).sub(earth.center),distance=radial.length();
    // Preserve the full mesh for deformed worlds. At planetary scale, the
    // reduced sphere still samples the same elevation data and texture.
    const deformed=!!earth.craters?.length;
    const useOrbit=!deformed&&distance>earth.r*2.2;
    const useSections=!deformed&&!useOrbit;
    earthFallbackBlend.value=0;
    earthFallbackEye.value.set(0,0,0);
    earth.mesh.geometry=useOrbit?earthGlobe.orbit:earthGlobe.detail;
    if(useSections)earth.mesh.layers.disable(0);
    else earth.mesh.layers.enable(0);
    let horizon=0;
    if(useSections){
      // The occluding sphere sits below the rendered triangles. Include the
      // highest visible terrain beyond that reference sphere's horizon.
      const innerRadius=earth.r-worldSize(12);
      horizon=Math.acos(Math.min(1,innerRadius/Math.max(1,distance)))+
        Math.acos(innerRadius/earthGlobe.maxRadius);
      radial.normalize().applyQuaternion(earthGlobe.inverse.copy(earth.mesh.quaternion).invert());
      if(distance<earthGlobe.maxRadius+80){
        // The walking mesh may lie inside a coarse triangle on steep terrain.
        // Lower only nearby fallback faces so they can still fill uncovered
        // pixels when the observer would otherwise see their back faces.
        const altitude=distance-earth.r;
        const globeHeight=sampleEarthElevationLocal(radial);
        const regionalHeight=fullScaleTerrain?sampleEarthRegionalSurface(radial):globeHeight;
        earthFallbackEye.value.copy(radial).multiplyScalar(distance);
        // The regional mesh and globe share border vertices. Moving each
        // layer by a different amount opened gaps along their handoff.
        earthFallbackBlend.value=THREE.MathUtils.smoothstep(
          Math.max(globeHeight,regionalHeight)-altitude,-60,0);
      }
    }
    if(useSections){
      const cos=Math.cos(horizon),sin=Math.sin(horizon);
      for(const section of earthGlobe.sections){
        section.mesh.visible=section.center.dot(radial)>=cos*section.cosRadius-sin*section.sinRadius;
      }
    }else if(earthGlobe.showSections){
      for(const section of earthGlobe.sections)section.mesh.visible=false;
    }
    earthGlobe.showSections=useSections;
    // In overview the camera can be kilometres away while the astronaut
    // still needs walking triangles for contact. Fade their on-screen
    // footprint before the top-down view would submit the entire tile ring.
    const cameraDistance=overview?cameraWorld.distanceTo(pos):0;
    const coverage=1-THREE.MathUtils.smoothstep(cameraDistance,60,360);
    const cutaway=earthSurfaceCutaway.chordSq.value;
    earthCameraCutaway.value=coverage>0&&cutaway>=0?cutaway*coverage*coverage:-1;
    // As the visible cap contracts, converge on the same coarse height
    // field before exposing it. Keep full contact geometry at ground level.
    const fullCap=earthSurfaceTiles.terrainChordSq;
    const remaining=fullCap>0?Math.sqrt(Math.max(0,earthCameraCutaway.value)/fullCap):0;
    earthTileMorph.value=1-THREE.MathUtils.smoothstep(remaining,.12,1);
    earthDetailRoot.visible=earthCameraCutaway.value>=0&&!useOrbit;
  }
  function buildPermanentMountainPatches(){
    const R=20000,S=160,N=S+1;
    for(const site of EARTH_MOUNTAIN_SITES){
      const lon=(site.baseLon+180)/360*Math.PI*2,lat=site.baseLat*Math.PI/180,cl=Math.cos(lat);
      const centerLocal=V3(-Math.cos(lon)*cl,Math.sin(lat),Math.sin(lon)*cl).normalize();
      const anchorHeight=sampleEarthElevationRaster(centerLocal);
      const q=new THREE.Quaternion().setFromUnitVectors(V3(0,1,0),centerLocal),qi=q.clone().invert();
      const tx=V3(1,0,0).applyQuaternion(q),tz=V3(0,0,1).applyQuaternion(q),dir=new THREE.Vector3(),point=new THREE.Vector3();
      const positions=new Float32Array(N*N*3),uvs=new Float32Array(N*N*2),indices=[];
      for(let j=0;j<N;j++)for(let i=0;i<N;i++){
        const x=-R+i/S*R*2,z=-R+j/S*R*2,k=j*N+i;
        dir.copy(centerLocal).addScaledVector(tx,x/earth.r).addScaledVector(tz,z/earth.r).normalize();
        const elevation=sampleEarthElevationRaster(dir);
        point.copy(dir).multiplyScalar(earth.r+elevation+.22).addScaledVector(centerLocal,-(earth.r+anchorHeight)).applyQuaternion(qi);
        positions[k*3]=point.x;positions[k*3+1]=point.y;positions[k*3+2]=point.z;
        const theta=Math.acos(Math.max(-1,Math.min(1,dir.y)));let phi=Math.atan2(dir.z,-dir.x);if(phi<0)phi+=Math.PI*2;
        uvs[k*2]=phi/(Math.PI*2);uvs[k*2+1]=1-theta/Math.PI;
      }
      for(let j=0;j<S;j++)for(let i=0;i<S;i++){const a=j*N+i,b=a+1,c=a+N,d=c+1;indices.push(a,c,b,b,c,d);}
      const geo=new THREE.BufferGeometry();geo.setAttribute('position',new THREE.BufferAttribute(positions,3));geo.setAttribute('uv',new THREE.BufferAttribute(uvs,2));geo.setIndex(indices);geo.computeVertexNormals();geo.computeBoundingSphere();
      const mesh=new THREE.Mesh(geo,earth.mesh.material);mesh.position.copy(centerLocal).multiplyScalar(earth.r+anchorHeight);mesh.quaternion.copy(q);mesh.castShadow=false;mesh.receiveShadow=false;mesh.renderOrder=1;
      earth.mesh.add(mesh);earthMountainPatches.push({mesh,centerLocal,cosRadius:Math.cos(R/earth.r*.92)});
    }
  }
  (function loadEarthElevation(){
    function finish(){
      for(const s of EARTH_MOUNTAIN_SITES)s.summitLift=Math.max(0,worldMeters(s.peakM)-sampleMountainRegionBase(s,s.peakLocal));
      // Precompute a low-cost global relief mask from the full NASA raster.
      // It marks real mountain belts and escarpments, so walking-scale ridges
      // are added where the topography is genuinely rugged, not everywhere.
      earthElevation.rugged=window.GodmanTerrainSurface.ruggednessField(
        earthElevation.data,earthElevation.w,earthElevation.h,
        earthElevation.ruggedW,earthElevation.ruggedH,EARTH_ELEVATION_MAX);
      const gw=earthElevation.segW+1,gh=earthElevation.segH+1;
      earthElevation.grid=new Float32Array(gw*gh);
      const longitudes=Array.from({length:gw},(_,i)=>{
        const u=i/earthElevation.segW,phi=u*Math.PI*2;
        return {u,x:-Math.cos(phi),z:Math.sin(phi)};
      });
      for(let j=0;j<gh;j++){
        const v=j/earthElevation.segH,theta=v*Math.PI,sin=Math.sin(theta),cos=Math.cos(theta);
        for(let i=0;i<gw;i++){
          const {u,x,z}=longitudes[i];
          elevationLocalN.set(x*sin,cos,z*sin);
          earthElevation.grid[j*gw+i]=sampleEarthElevationRaster(elevationLocalN,sampleEarthElevationUV(u,v));
        }
      }
      buildStableEarthMountains();
      earthElevation.ready=true;
      if(!loaderHidden){
        loadText.textContent='Preparing the landing area…';
        loadBar.style.width='55%';
      }
      setTimeout(()=>{if(grounded&&groundPlanet===earth)spawnOn(earth);},0);
    }
    // Start the high-resolution regional rasters alongside the global
    // raster so a slow network pays for one round of requests.
    let pending=EARTH_MOUNTAIN_SITES.length+1;
    const done=()=>{if(--pending===0&&earthElevation.data)finish();};
    for(const s of EARTH_MOUNTAIN_SITES){
      const regional=new Image();
      regional.onload=()=>{s.data=elevationPixels(regional,256,256);done();};
      regional.onerror=done;
      regional.src='assets/earth/mountains/'+s.file;
    }
    const img=new Image();
    img.onload=()=>{
      earthElevation.data=elevationPixels(img,earthElevation.w,earthElevation.h);
      done();
    };
    img.onerror=failEarthLoad;
    img.src='assets/earth/earth_elevation_nasa_4096.png';
  })();
  tryRealTexture(moon, TXP + 'moonmap1k.jpg');
  tryRealTexture(mars, TXP + 'marsmap1k.jpg');
  tryRealTexture(jupiter, TXP + 'jupitermap.jpg');
  tryRealTexture(saturn, TXP + 'saturnmap.jpg');
  tryRealTexture(saturn, TXP + 'saturnringcolor.jpg', 'ring');
  tryRealTexture(uranus, TXP + 'uranusmap.jpg');
  tryRealTexture(neptune, TXP + 'neptunemap.jpg');

  function nearestStarTo(point) {
    let best = stars[0], bd = Infinity;
    for (const s of stars) {
      if(s.blackhole)continue;
      const d = point.distanceToSquared(s.center);
      if (d < bd) { bd = d; best = s; }
    }
    return best;
  }

  const eclipseStarVector=new THREE.Vector3(),eclipseBodyVector=new THREE.Vector3();
  function stellarVisibility(observer,star,standingBody){
    eclipseStarVector.copy(star.center).sub(observer);
    const starDistance=eclipseStarVector.length();
    if(starDistance<=star.r)return 1;
    eclipseStarVector.divideScalar(starDistance);
    const starSin=Math.min(.9999,star.r/starDistance);
    const starAngular=Math.asin(starSin),starCos=Math.sqrt(1-starSin*starSin);
    let visibility=1;
    for(const body of planets){
      if(body===star||body===standingBody||body.isStar||body.destroyed)continue;
      eclipseBodyVector.copy(body.center).sub(observer);
      const distanceSq=eclipseBodyVector.lengthSq();
      if(distanceSq<=(body.r*1.01)**2||distanceSq>=starDistance*starDistance)continue;
      const bodyDistance=Math.sqrt(distanceSq);
      eclipseBodyVector.divideScalar(bodyDistance);
      const alignment=eclipseBodyVector.dot(eclipseStarVector);
      const bodySin=Math.min(.9999,body.r/bodyDistance);
      // Cosine of the sum of angular radii. Only overlapping discs need angles.
      if(alignment<=starCos*Math.sqrt(1-bodySin*bodySin)-starSin*bodySin)continue;
      const separation=Math.acos(Math.max(-1,Math.min(1,alignment)));
      const bodyAngular=Math.asin(bodySin);
      visibility*=1-window.GodmanEarthEvents.diskCoverage(starAngular,bodyAngular,separation);
      if(visibility<.002)return 0;
    }
    return visibility;
  }

  // ---------- Astronaut rig ----------
  const player = new THREE.Group();
  const PSCALE = 0.45;
  const rig = {};
  let flame;
  function buildAstronautLegacy() {
    const suit  = new THREE.MeshStandardMaterial({ color: 0xe8e9e6, roughness: 0.72, metalness: 0.02 });
    const shade = new THREE.MeshStandardMaterial({ color: 0xb8bdc3, roughness: 0.8, metalness: 0.03 });
    const joint = new THREE.MeshStandardMaterial({ color: 0x747b83, roughness: 0.68, metalness: 0.12 });
    const dark  = new THREE.MeshStandardMaterial({ color: 0x20262c, roughness: 0.62, metalness: 0.18 });
    const glass = new THREE.MeshStandardMaterial({ color: 0x07101b, emissive: 0x03070d, roughness: 0.08, metalness: 0.25 });
    const accent = new THREE.MeshStandardMaterial({ color: 0xb94d20, roughness: 0.62, metalness: 0.04 });
    const glowBlue = new THREE.MeshBasicMaterial({ color: 0x66ccff });
    const glowGreen = new THREE.MeshBasicMaterial({ color: 0x7dffa8 });

    function add(parent, mesh, x, y, z) { mesh.position.set(x, y, z); parent.add(mesh); return mesh; }

    // hips
    add(player, new THREE.Mesh(new THREE.SphereGeometry(0.74, 16, 12), shade), 0, 1.2, 0).scale.set(1, 0.6, 0.85);
    add(player, new THREE.Mesh(new THREE.CylinderGeometry(0.8, 0.8, 0.2, 16), accent), 0, 1.5, 0); // belt

    // torso group — leans, sways, bobs
    const torso = new THREE.Group();
    torso.position.set(0, 1.55, 0);
    player.add(torso);
    rig.torso = torso;
    add(torso, new THREE.Mesh(new THREE.CylinderGeometry(0.95, 0.78, 1.5, 18), suit), 0, 0.75, 0);
    add(torso, new THREE.Mesh(new THREE.SphereGeometry(0.95, 18, 14), suit), 0, 1.5, 0).scale.set(1, 0.55, 1);
    // chest control panel
    add(torso, new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.6, 0.24), dark), 0, 0.95, -0.82);
    add(torso, new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.1, 0.06), accent), -0.24, 1.05, -0.97);
    add(torso, new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.1, 0.06), glowBlue), 0, 1.05, -0.97);
    add(torso, new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.1, 0.06), glowGreen), 0.24, 1.05, -0.97);
    add(torso, new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.14, 0.06), shade), 0, 0.8, -0.97);
    // shoulders
    add(torso, new THREE.Mesh(new THREE.SphereGeometry(0.42, 12, 10), joint), -1.05, 1.18, 0);
    add(torso, new THREE.Mesh(new THREE.SphereGeometry(0.42, 12, 10), joint), 1.05, 1.18, 0);
    // neck
    add(torso, new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.4, 0.24, 12), shade), 0, 1.66, 0);

    // head group — pitches to look around
    const head = new THREE.Group();
    head.position.set(0, 1.9, 0);
    head.scale.setScalar(0.62); // human helmet/body proportion instead of an oversized character head
    torso.add(head);
    rig.head = head;
    add(head, new THREE.Mesh(new THREE.SphereGeometry(0.84, 22, 18), suit), 0, 0, 0);
    const visor = add(head, new THREE.Mesh(new THREE.SphereGeometry(0.76, 22, 18), glass), 0, 0.02, -0.2);
    visor.scale.set(0.95, 0.8, 0.9);
    add(head, new THREE.Mesh(new THREE.TorusGeometry(0.56, 0.05, 8, 20), shade), 0, -0.25, -0.28).rotation.x = 1.3;
    add(head, new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), glowBlue), -0.72, 0.1, -0.3);
    add(head, new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), glowBlue), 0.72, 0.1, -0.3);

    // backpack on the torso (leans with the body)
    add(torso, new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.8, 0.72), dark), 0, 0.85, 0.95);
    add(torso, new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.14, 0.05), glowBlue), 0, 0.85, 1.33);
    add(torso, new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 1.5, 10), shade), -0.45, 0.85, 1.45);
    add(torso, new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 1.5, 10), shade), 0.45, 0.85, 1.45);
    add(torso, new THREE.Mesh(new THREE.SphereGeometry(0.28, 10, 8), accent), -0.45, 1.62, 1.45);
    add(torso, new THREE.Mesh(new THREE.SphereGeometry(0.28, 10, 8), accent), 0.45, 1.62, 1.45);
    add(torso, new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.24, 0.32, 8), dark), -0.45, 0.02, 1.45);
    add(torso, new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.24, 0.32, 8), dark), 0.45, 0.02, 1.45);
    // life-support hoses, pack to helmet
    const hoseL = add(torso, new THREE.Mesh(new THREE.TorusGeometry(0.48, 0.055, 6, 12, 2.2), joint), -0.62, 1.35, 0.5);
    hoseL.rotation.y = Math.PI / 2;
    const hoseR = add(torso, new THREE.Mesh(new THREE.TorusGeometry(0.48, 0.055, 6, 12, 2.2), joint), 0.62, 1.35, 0.5);
    hoseR.rotation.y = Math.PI / 2;
    // thruster flame
    flame = new THREE.Mesh(
      new THREE.ConeGeometry(0.3, 1.5, 8),
      new THREE.MeshBasicMaterial({ color: 0xff9a2e, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending })
    );
    flame.rotation.x = Math.PI;
    flame.position.set(0, -0.5, 1.45);
    flame.visible = false;
    torso.add(flame);

    // two-segment arms (shoulder + elbow)
    function arm(side) {
      const sh = new THREE.Group();
      sh.position.set(side * 1.05, 1.18, 0);
      torso.add(sh);
      const upper = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.21, 0.55, 10), suit);
      upper.position.y = -0.3;
      sh.add(upper);
      const elJoint = new THREE.Mesh(new THREE.SphereGeometry(0.23, 8, 6), joint);
      elJoint.position.set(0, -0.58, 0);
      sh.add(elJoint);
      const el = new THREE.Group();
      el.position.set(0, -0.58, 0);
      sh.add(el);
      const fore = new THREE.Mesh(new THREE.CylinderGeometry(0.21, 0.18, 0.5, 10), suit);
      fore.position.y = -0.27;
      el.add(fore);
      const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.12, 10), accent);
      cuff.position.y = -0.5;
      el.add(cuff);
      const glove = new THREE.Mesh(new THREE.SphereGeometry(0.24, 10, 8), dark);
      glove.position.y = -0.62;
      el.add(glove);
      return { sh: sh, el: el };
    }
    rig.armL = arm(-1);
    rig.armR = arm(1);
    rig.armL.sh.rotation.z = -0.12;
    rig.armR.sh.rotation.z = 0.12;

    // laser blaster, gripped in the right hand — hidden until equipped with L.
    // The barrel runs along -Y (the forearm's pointing axis) so it aims wherever
    // the hand points when the arm is raised.
    (function buildGun() {
      const metal = new THREE.MeshPhongMaterial({ color: 0x2a2f3a, shininess: 60, specular: 0x8895a8 });
      const trim  = new THREE.MeshPhongMaterial({ color: 0x444b58, shininess: 40 });
      const hot   = new THREE.MeshBasicMaterial({ color: 0xff4a2a });
      const g = new THREE.Group();
      const body   = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.5, 0.28), metal); body.position.y = -0.12; g.add(body);
      const sight  = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.12, 0.16), trim); sight.position.set(0, 0.06, -0.02); g.add(sight);
      const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 0.6, 14), metal); barrel.position.y = -0.6; g.add(barrel);
      const ring   = new THREE.Mesh(new THREE.TorusGeometry(0.11, 0.03, 8, 16), trim); ring.position.y = -0.78; ring.rotation.x = Math.PI/2; g.add(ring);
      const emit   = new THREE.Mesh(new THREE.SphereGeometry(0.1, 12, 10), hot); emit.position.y = -0.92; g.add(emit);
      const grip   = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.34, 0.18), metal); grip.position.set(0, 0.0, 0.22); grip.rotation.x = 0.35; g.add(grip);
      const muzzle = new THREE.Object3D(); muzzle.position.y = -1.02; g.add(muzzle);
      g.position.set(0, -0.66, 0);   // sit in the glove at the end of the forearm
      g.visible = false;
      rig.armR.el.add(g);
      rig.gun = g; rig.gunTip = muzzle;
    })();

    // two-segment legs (hip + knee) with boots
    function leg(side) {
      const hip = new THREE.Group();
      hip.position.set(side * 0.42, 1.15, 0);
      player.add(hip);
      const hipJoint = new THREE.Mesh(new THREE.SphereGeometry(0.3, 8, 6), joint);
      hip.add(hipJoint);
      const thigh = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.26, 0.55, 10), suit);
      thigh.position.y = -0.3;
      hip.add(thigh);
      const kneeJoint = new THREE.Mesh(new THREE.SphereGeometry(0.26, 8, 6), joint);
      kneeJoint.position.set(0, -0.58, 0);
      hip.add(kneeJoint);
      const knee = new THREE.Group();
      knee.position.set(0, -0.58, 0);
      hip.add(knee);
      const shin = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.22, 0.5, 10), suit);
      shin.position.y = -0.27;
      knee.add(shin);
      const boot = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.28, 0.85), dark);
      boot.position.set(0, -0.56, -0.18);
      knee.add(boot);
      return { hip: hip, knee: knee };
    }
    rig.legL = leg(-1);
    rig.legR = leg(1);
  }

  // High-detail EVA suit assembled from smooth, shaped components while
  // retaining the lightweight articulated rig used by the game animation.
  function buildAstronautPrevious() {
    const fabricColor = canvasTex((x,w,h)=>{
      x.fillStyle='#cbc8bf';x.fillRect(0,0,w,h);
      for(let y=0;y<h;y+=4){
        x.fillStyle=y%8?'rgba(255,255,255,.055)':'rgba(38,43,45,.035)';x.fillRect(0,y,w,1);
      }
      for(let i=0;i<900;i++){
        const v=165+Math.floor(Math.random()*45);x.fillStyle=`rgba(${v},${v},${v-3},.08)`;
        x.fillRect(Math.random()*w,Math.random()*h,1,1);
      }
    },128,128);
    const fabricBump = canvasTex((x, w, h) => {
      x.fillStyle = '#888'; x.fillRect(0, 0, w, h);
      for (let i = 0; i < w; i += 4) {
        x.fillStyle = i % 8 ? '#929292' : '#777'; x.fillRect(i, 0, 1, h);
      }
      for (let j = 0; j < h; j += 4) {
        x.fillStyle = j % 8 ? 'rgba(255,255,255,.12)' : 'rgba(0,0,0,.1)'; x.fillRect(0, j, w, 1);
      }
    }, 128, 128);
    fabricBump.wrapS = fabricBump.wrapT = THREE.RepeatWrapping;
    fabricBump.repeat.set(7, 10);
    fabricColor.wrapS=fabricColor.wrapT=THREE.RepeatWrapping;
    fabricColor.repeat.set(7,10);fabricColor.encoding=THREE.sRGBEncoding;

    const suit = new THREE.MeshPhysicalMaterial({ color: 0xf1eee5, map:fabricColor, roughness: 0.76, metalness: 0, clearcoat:.09, clearcoatRoughness:.68, bumpMap: fabricBump, bumpScale: 0.022 });
    const softShade = new THREE.MeshPhysicalMaterial({ color: 0xaaa9a4, map:fabricColor, roughness: 0.86, metalness: 0, clearcoat:.025, clearcoatRoughness:.9, bumpMap: fabricBump, bumpScale: 0.019 });
    const seam = new THREE.MeshStandardMaterial({ color: 0x777b79, roughness: 0.92, metalness: 0.01 });
    const rubber = new THREE.MeshStandardMaterial({ color: 0x090d10, roughness: 0.8, metalness: 0.02 });
    const hardware = new THREE.MeshPhysicalMaterial({ color: 0x8e9697, roughness: 0.42, metalness: 0.54, clearcoat:.18,clearcoatRoughness:.3 });
    const ceramic = new THREE.MeshPhysicalMaterial({color:0xe8e4da,roughness:.42,metalness:.04,clearcoat:.46,clearcoatRoughness:.3});
    const orange = new THREE.MeshPhysicalMaterial({color:0x9c2921,roughness:.62,metalness:.02,clearcoat:.08,clearcoatRoughness:.55});
    const gold = new THREE.MeshPhysicalMaterial({ color: 0xb57a2b, roughness: 0.12, metalness: 0.9, emissive: 0x100600, clearcoat:.72,clearcoatRoughness:.08 });
    const visorMat = new THREE.MeshPhysicalMaterial({color:0x87663c,roughness:.035,metalness:.14,clearcoat:1,clearcoatRoughness:.012,reflectivity:1,transparent:true,opacity:.34,transmission:.52,depthWrite:false});
    const visorGlass = new THREE.MeshPhysicalMaterial({color:0xb8d5de,roughness:.012,metalness:0,transparent:true,opacity:.075,transmission:.9,reflectivity:1,clearcoat:1,clearcoatRoughness:.008,depthWrite:false});
    const panelMat = new THREE.MeshPhysicalMaterial({ color: 0x11181c, roughness: 0.42, metalness: 0.5, clearcoat:.24,clearcoatRoughness:.3 });
    const red = new THREE.MeshStandardMaterial({ color: 0xa12d22, roughness: 0.5 });
    const lightBlue = new THREE.MeshBasicMaterial({ color: 0x80d8e8 });
    const lightAmber = new THREE.MeshBasicMaterial({ color: 0xffb34f });
    const skin = new THREE.MeshPhysicalMaterial({color:0xb47f66,roughness:.72,metalness:0,clearcoat:.018});
    const hood = new THREE.MeshStandardMaterial({color:0x07090b,roughness:.96,metalness:0});
    const eyeWhite = new THREE.MeshPhysicalMaterial({color:0xe6dfd5,roughness:.42,clearcoat:.15});
    const eye = new THREE.MeshPhysicalMaterial({color:0x3a2618,roughness:.12,clearcoat:1,clearcoatRoughness:.03});
    const browMat=new THREE.MeshStandardMaterial({color:0x2b1a13,roughness:.9});
    const lipMat=new THREE.MeshStandardMaterial({color:0x6f342f,roughness:.78});

    function add(parent, mesh, x, y, z) {
      mesh.position.set(x || 0, y || 0, z || 0);
      parent.add(mesh);
      return mesh;
    }
    function lathe(profile, material, segments) {
      return new THREE.Mesh(new THREE.LatheGeometry(profile.map(p => new THREE.Vector2(p[0], p[1])), segments || 36), material);
    }
    function roundedBox(w, h, d, radius, material) {
      const r = Math.min(radius, w * 0.45, h * 0.45);
      const s = new THREE.Shape();
      s.moveTo(-w/2 + r, -h/2);
      s.lineTo(w/2 - r, -h/2); s.quadraticCurveTo(w/2, -h/2, w/2, -h/2 + r);
      s.lineTo(w/2, h/2 - r); s.quadraticCurveTo(w/2, h/2, w/2 - r, h/2);
      s.lineTo(-w/2 + r, h/2); s.quadraticCurveTo(-w/2, h/2, -w/2, h/2 - r);
      s.lineTo(-w/2, -h/2 + r); s.quadraticCurveTo(-w/2, -h/2, -w/2 + r, -h/2);
      const g = new THREE.ExtrudeGeometry(s, { depth: d, bevelEnabled: true, bevelSegments: 3, bevelSize: r * 0.28, bevelThickness: r * 0.28, curveSegments: 8 });
      g.translate(0, 0, -d / 2);
      return new THREE.Mesh(g, material);
    }
    function seamRing(parent, radius, y, material, tube) {
      const m = add(parent, new THREE.Mesh(new THREE.TorusGeometry(radius, tube || 0.018, 8, 30), material), 0, y, 0);
      m.rotation.x = Math.PI / 2;
      return m;
    }
    function taperedLimb(topR, bottomR, length, material) {
      const g = new THREE.Group();
      const core = add(g, new THREE.Mesh(new THREE.CylinderGeometry(topR, bottomR, length, 28, 4), material), 0, -length / 2, 0);
      core.scale.z = 0.92;
      const top = add(g, new THREE.Mesh(new THREE.SphereGeometry(topR, 24, 16), material), 0, 0, 0);
      top.scale.set(1, 0.55, 0.92);
      const bottom = add(g, new THREE.Mesh(new THREE.SphereGeometry(bottomR, 24, 16), material), 0, -length, 0);
      bottom.scale.set(1, 0.52, 0.92);
      return g;
    }

    // Lower pressure garment and waist bearing.
    const pelvis = add(player, lathe([[0.46,0],[0.57,0.12],[0.62,0.32],[0.58,0.5],[0.48,0.58]], softShade, 40), 0, 0.94, 0);
    pelvis.scale.z = 0.82;
    seamRing(player, 0.57, 1.48, hardware, 0.035);
    const beltBuckle = add(player, roundedBox(0.32, 0.16, 0.09, 0.035, hardware), 0, 1.48, -0.55);
    add(beltBuckle, new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.045, 0.025), lightAmber), 0, 0, -0.065);

    // Hard upper torso with a cloth pressure cover and shaped shoulder line.
    const torso = new THREE.Group();
    torso.position.set(0, 1.55, 0);
    player.add(torso); rig.torso = torso;
    const shell = add(torso, lathe([[0.56,0],[0.7,0.16],[0.78,0.52],[0.8,1.02],[0.7,1.42],[0.55,1.54]], suit, 48), 0, 0, 0);
    shell.scale.z = 0.72;
    seamRing(torso, 0.57, 0.08, seam, 0.025);
    seamRing(torso, 0.58, 1.46, hardware, 0.03);
    // Sculpted ceramic load-bearing plates create a recognizable modern EVA
    // silhouette while the pressure garment remains visible between them.
    for(const side of [-1,1]){
      const torsoPlate=add(torso,roundedBox(.43,.98,.065,.085,softShade),side*.255,.8,-.53);
      torsoPlate.rotation.z=side*-.055;
      add(torsoPlate,roundedBox(.04,.68,.018,.014,orange),side*-.15,.02,-.046);
    }
    const collarGuard=add(torso,new THREE.Mesh(new THREE.TorusGeometry(.57,.075,16,48,Math.PI*1.5),ceramic),0,1.43,-.02);
    collarGuard.rotation.x=Math.PI/2;collarGuard.rotation.z=Math.PI*.25;

    // Layered chest control unit, connectors, gauges and restraint webbing.
    const chest = add(torso, roundedBox(0.72, 0.46, 0.16, 0.068, panelMat), 0, 0.82, -0.61);
    add(chest, roundedBox(0.57, 0.09, 0.025, 0.016, softShade), 0, 0.115, -0.1);
    const screen = add(chest, roundedBox(0.23, 0.13, 0.028, 0.014, rubber), -0.14, -0.045, -0.1);
    add(screen, new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.018, 0.012), lightBlue), 0, 0.02, -0.03);
    add(screen, new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.012, 0.012), lightBlue), -0.03, -0.025, -0.03);
    for (let i = 0; i < 3; i++) add(chest, new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.026, 0.02, 16), i === 0 ? red : hardware), 0.13 + i * 0.078, -0.015, -0.105).rotation.x = Math.PI / 2;
    const strapL = add(torso, roundedBox(0.07, 1.15, 0.035, 0.02, seam), -0.43, 0.85, -0.53); strapL.rotation.z = -0.12;
    const strapR = add(torso, roundedBox(0.07, 1.15, 0.035, 0.02, seam), 0.43, 0.85, -0.53); strapR.rotation.z = 0.12;
    for (const x of [-0.58, 0.58]) {
      const port = add(torso, new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.08, 24), hardware), x, 0.48, -0.56);
      port.rotation.x = Math.PI / 2;
    }

    // Shoulder bearings are recessed into the torso rather than floating balls.
    for (const side of [-1, 1]) {
      const bearing = add(torso, new THREE.Mesh(new THREE.TorusGeometry(0.24, 0.055, 12, 32), hardware), side * 0.82, 1.18, 0);
      bearing.rotation.y = Math.PI / 2;
      const cover = add(torso, new THREE.Mesh(new THREE.SphereGeometry(0.29, 28, 20), softShade), side * 0.78, 1.18, 0);
      cover.scale.set(0.72, 1, 1);
      const shoulderArmor=add(torso,new THREE.Mesh(new THREE.SphereGeometry(.285,36,22,0,Math.PI*2,0,Math.PI*.55),suit),side*.8,1.2,0);
      shoulderArmor.scale.set(.72,.64,.96);shoulderArmor.rotation.z=side*.12;
    }

    // Helmet: pressure neck ring, smooth shell, metal locking ring and layered gold visor.
    const head = new THREE.Group();
    head.position.set(0, 1.87, 0);
    torso.add(head); rig.head = head;
    const neckRing = add(head, new THREE.Mesh(new THREE.TorusGeometry(0.4, 0.075, 14, 40), hardware), 0, -0.39, 0);
    neckRing.rotation.x = Math.PI / 2;
    // Separate rear pressure shell and forward visor dome prevent intersecting
    // spheres from producing the old jagged black slit at close range.
    const helmet = add(head, new THREE.Mesh(new THREE.SphereGeometry(0.56,48,32,0,Math.PI,0,Math.PI),ceramic),0,.02,0);
    helmet.scale.set(.94,1.02,.94);
    const pressureHood=add(head,new THREE.Mesh(new THREE.SphereGeometry(.39,36,24),hood),0,-.035,-.045);
    pressureHood.scale.set(.86,1,.72);
    const face=add(head,new THREE.Mesh(new THREE.SphereGeometry(.31,40,28),skin),0,-.06,-.155);
    face.scale.set(.73,.96,.54);face.renderOrder=5;
    const chin=add(head,new THREE.Mesh(new THREE.SphereGeometry(.11,28,18),skin),0,-.285,-.252);chin.scale.set(1.05,.62,.68);chin.renderOrder=5;
    for(const side of [-1,1]){
      const sclera=add(head,new THREE.Mesh(new THREE.SphereGeometry(.031,20,14),eyeWhite),side*.081,.012,-.315);
      sclera.scale.set(1.15,.62,.45);sclera.renderOrder=6;
      const iris=add(head,new THREE.Mesh(new THREE.SphereGeometry(.0135,18,12),eye),side*.081,.011,-.335);iris.scale.z=.48;iris.renderOrder=6;
      const brow=add(head,roundedBox(.105,.016,.018,.007,browMat),side*.081,.071,-.322);brow.rotation.z=side*.08;brow.renderOrder=6;
      const ear=add(head,new THREE.Mesh(new THREE.SphereGeometry(.045,20,14),skin),side*.225,-.07,-.19);ear.scale.set(.55,1,.5);ear.renderOrder=5;
    }
    const nose=add(head,new THREE.Mesh(new THREE.SphereGeometry(.026,22,16),skin),0,-.055,-.348);nose.scale.set(.78,1.08,.58);nose.renderOrder=6;
    const mouth=add(head,roundedBox(.105,.014,.018,.007,lipMat),0,-.145,-.335);mouth.renderOrder=6;
    const visorGeometry=new THREE.SphereGeometry(.53,48,30,Math.PI,Math.PI,.16,Math.PI-.32);
    const visor=add(head,new THREE.Mesh(visorGeometry,visorMat),0,.035,-.015);
    visor.scale.set(.9,.84,.78);
    visor.renderOrder=7;
    const outerVisor=add(head,new THREE.Mesh(new THREE.SphereGeometry(.538,48,30,Math.PI,Math.PI,.16,Math.PI-.32),visorGlass),0,.04,-.022);
    outerVisor.scale.set(.905,.845,.785);outerVisor.renderOrder=8;
    const visorGold = add(head, new THREE.Mesh(new THREE.TorusGeometry(0.405, 0.035, 10, 48), gold), 0, -0.02, -0.34);
    visorGold.scale.set(1, 0.73, 1); visorGold.rotation.x = 0.05;
    const brow = add(head, roundedBox(0.72, 0.09, 0.08, 0.025, softShade), 0, 0.4, -0.23);
    brow.rotation.x = -0.18;
    for (const side of [-1, 1]) {
      add(head, new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.08, 20), hardware), side * 0.48, -0.03, -0.05).rotation.z = Math.PI / 2;
    }
    const comms=add(head,roundedBox(.13,.18,.08,.03,panelMat),-.48,.13,-.03);
    add(comms,new THREE.Mesh(new THREE.CircleGeometry(.025,18),lightBlue),0,.035,-.046);

    // Portable life-support system with rounded housing, tanks, plumbing and thrusters.
    const pack = add(torso, roundedBox(.94, 1.24, .42, .15, suit), 0, .76, .64);
    const packPanel = add(pack, roundedBox(.68, .84, .06, .07, ceramic), 0, .02, .245);
    for (const x of [-0.255, 0.255]) {
      const tank = add(pack, new THREE.Mesh(new THREE.CylinderGeometry(.135,.135,.78,28),softShade),x,0,.205);
      seamRing(tank,.15,.25,seam,.015);seamRing(tank,.15,-.25,seam,.015);
      add(pack,new THREE.Mesh(new THREE.CylinderGeometry(.055,.085,.13,20),hardware),x,-.51,.22);
    }
    add(packPanel, roundedBox(0.46, 0.14, 0.025, 0.02, rubber), 0, 0.39, 0.08);
    add(packPanel, new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.025, 0.012), lightBlue), 0, 0.39, 0.105);
    for(let fin=-2;fin<=2;fin++){
      const radiator=add(packPanel,new THREE.Mesh(new THREE.BoxGeometry(.64,.035,.035),softShade),0,fin*.16,.075);
      radiator.rotation.z=.01*fin;
    }
    for(const side of [-1,1]){
      const thruster=add(pack,new THREE.Mesh(new THREE.CylinderGeometry(.075,.11,.18,24),hardware),side*.43,-.58,.29);
      thruster.rotation.x=Math.PI/2;
      add(pack,new THREE.Mesh(new THREE.TorusGeometry(.11,.02,10,28),orange),side*.42,.52,.28).rotation.x=Math.PI/2;
    }
    function hose(points) {
      return new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 28, 0.032, 8, false), rubber);
    }
    add(torso, hose([V3(-0.5,1.3,0.48),V3(-0.7,1.55,0.3),V3(-0.52,1.72,0.05)]), 0, 0, 0);
    add(torso, hose([V3(0.5,1.3,0.48),V3(0.7,1.55,0.3),V3(0.52,1.72,0.05)]), 0, 0, 0);

    flame = new THREE.Group();
    const flameOuter = add(flame, new THREE.Mesh(new THREE.ConeGeometry(0.21, 1.0, 24, 1, true), new THREE.MeshBasicMaterial({ color: 0x5a9dff, transparent: true, opacity: 0.38, blending: THREE.AdditiveBlending, depthWrite: false })), 0, -0.35, 0);
    const flameInner = add(flame, new THREE.Mesh(new THREE.ConeGeometry(0.1, 0.68, 20), new THREE.MeshBasicMaterial({ color: 0xeaf7ff, transparent: true, opacity: 0.78, blending: THREE.AdditiveBlending, depthWrite: false })), 0, -0.2, 0);
    flameOuter.rotation.x = flameInner.rotation.x = Math.PI;
    flame.position.set(0, -0.38, 1.13); flame.visible = false; torso.add(flame);

    // Multi-layer articulated arms with fabric bellows and shaped gloves.
    function arm(side) {
      const sh = new THREE.Group(); sh.position.set(side * 0.79, 1.18, 0); torso.add(sh);
      const upper = taperedLimb(0.25, 0.205, 0.62, suit); upper.rotation.z = side * 0.03; sh.add(upper);
      seamRing(upper, 0.245, -0.09, seam, 0.018);
      if(side<0)seamRing(upper,.232,-.3,orange,.038);
      if(side>0){
        const missionPatch=add(upper,roundedBox(.16,.12,.018,.018,ceramic),0,-.23,-.225);
        add(missionPatch,new THREE.Mesh(new THREE.BoxGeometry(.14,.035,.008),red),0,-.035,-.02);
        add(missionPatch,new THREE.Mesh(new THREE.BoxGeometry(.055,.045,.008),panelMat),-.038,.026,-.02);
      }
      const el = new THREE.Group(); el.position.set(0, -0.64, 0); sh.add(el);
      const elbowBellows = add(el, new THREE.Mesh(new THREE.SphereGeometry(0.215, 28, 18), seam), 0, 0, 0); elbowBellows.scale.set(1, 0.7, 0.95);
      for (let i = -1; i <= 1; i++) seamRing(el, 0.205 - Math.abs(i) * 0.012, i * 0.055, rubber, 0.012);
      const fore = taperedLimb(0.205, 0.165, 0.56, suit); fore.position.y = -0.02; el.add(fore);
      const gauntlet=add(el,roundedBox(.31,.34,.12,.055,ceramic),0,-.37,-.18);
      if(side<0)add(gauntlet,roundedBox(.23,.055,.025,.012,orange),0,.02,-.075);
      seamRing(el, 0.17, -0.57, hardware, 0.022);
      const glove = add(el, roundedBox(0.3, 0.3, 0.24, 0.09, softShade), 0, -0.69, -0.015);
      for (let f = 0; f < 4; f++) {
        const finger = add(glove, new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.023, 0.12, 12), softShade), -0.09 + f * 0.06, -0.17, -0.03);
        finger.scale.z = 0.8;
      }
      return { sh: sh, el: el };
    }
    rig.armL = arm(-1); rig.armR = arm(1);
    rig.armL.sh.rotation.z = -0.12; rig.armR.sh.rotation.z = 0.12;

    // Hidden orbital-laser tool, rebuilt with the same PBR hardware language.
    (function buildGun() {
      const g = new THREE.Group();
      add(g, roundedBox(0.2, 0.46, 0.24, 0.045, hardware), 0, -0.12, 0);
      add(g, new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.085, 0.58, 24), hardware), 0, -0.58, 0);
      const ring = add(g, new THREE.Mesh(new THREE.TorusGeometry(0.09, 0.02, 10, 24), rubber), 0, -0.8, 0); ring.rotation.x = Math.PI / 2;
      add(g, new THREE.Mesh(new THREE.SphereGeometry(0.07, 18, 12), red), 0, -0.9, 0);
      const muzzle = new THREE.Object3D(); muzzle.position.y = -0.98; g.add(muzzle);
      g.position.set(0, -0.68, 0); g.visible = false; rig.armR.el.add(g);
      rig.gun = g; rig.gunTip = muzzle;
    })();

    // Anatomical leg taper, flexible knee bellows, protective pads and bevelled boots.
    function leg(side) {
      const hip = new THREE.Group(); hip.position.set(side * 0.3, 1.19, 0); player.add(hip);
      const hipSeal = add(hip, new THREE.Mesh(new THREE.SphereGeometry(0.285, 30, 20), seam), 0, 0, 0); hipSeal.scale.set(1, 0.78, 0.92);
      const thigh = taperedLimb(0.285, 0.235, 0.66, suit); thigh.position.y = -0.02; hip.add(thigh);
      const thighPlate=add(hip,roundedBox(.34,.42,.11,.06,ceramic),0,-.31,-.235);
      if(side>0)add(thighPlate,roundedBox(.24,.045,.025,.012,orange),0,.11,-.07);
      seamRing(thigh, 0.265, -0.12, seam, 0.018);
      const knee = new THREE.Group(); knee.position.set(0, -0.69, 0); hip.add(knee);
      const kneeBellows = add(knee, new THREE.Mesh(new THREE.SphereGeometry(0.235, 28, 18), seam), 0, 0, 0); kneeBellows.scale.set(1, 0.72, 0.95);
      for (let i = -1; i <= 1; i++) seamRing(knee, 0.225 - Math.abs(i) * 0.012, i * 0.055, rubber, 0.012);
      add(knee, roundedBox(0.34, 0.23, 0.13, 0.055, ceramic), 0, -0.02, -0.22);
      const shin = taperedLimb(0.23, 0.19, 0.58, suit); shin.position.y = -0.04; knee.add(shin);
      seamRing(knee, 0.19, -0.61, hardware, 0.022);
      const boot = add(knee, roundedBox(0.43, 0.27, 0.68, 0.085, softShade), 0, -0.73, -0.13);
      boot.rotation.x = -0.05;
      add(boot,roundedBox(.39,.16,.3,.05,ceramic),0,.035,-.3);
      add(boot, roundedBox(0.4, 0.055, 0.7, 0.018, rubber), 0, -0.16, 0);
      for(let tread=-2;tread<=2;tread++)add(boot,new THREE.Mesh(new THREE.BoxGeometry(.38,.035,.055),rubber),0,-.205,tread*.12);
      return { hip: hip, knee: knee };
    }
    rig.legL = leg(-1); rig.legR = leg(1);
  }
  // Reference-inspired expedition suit, built from scratch as a lightweight
  // articulated Three.js model. It shares no visible geometry with the former
  // white EVA suit; only the animation rig contract is retained.
  (function buildEmberAstronaut() {
    const weave=canvasTex((x,w,h)=>{
      x.fillStyle='#7a2b14';x.fillRect(0,0,w,h);
      for(let i=0;i<w;i+=3){x.fillStyle=i%6?'#943a1d':'#542011';x.fillRect(i,0,1,h);}
      for(let y=0;y<h;y+=5){x.fillStyle='rgba(235,145,85,.10)';x.fillRect(0,y,w,1);}
    },128,128);
    weave.wrapS=weave.wrapT=THREE.RepeatWrapping;weave.repeat.set(8,12);
    const under=new THREE.MeshPhysicalMaterial({color:0xb34920,map:weave,roughness:.86,metalness:.01,clearcoat:.035,clearcoatRoughness:.82});
    const flex=new THREE.MeshStandardMaterial({color:0x080a0c,roughness:.94,metalness:.01});
    const joint=new THREE.MeshStandardMaterial({color:0x4e1c11,map:weave,roughness:.94,metalness:.01});
    const utility=new THREE.MeshPhysicalMaterial({color:0x111417,roughness:.72,metalness:.12,clearcoat:.12,clearcoatRoughness:.56});
    const armor=new THREE.MeshPhysicalMaterial({color:0xa94420,roughness:.58,metalness:.1,clearcoat:.28,clearcoatRoughness:.35});
    const armorSoft=new THREE.MeshPhysicalMaterial({color:0x853016,roughness:.7,metalness:.04,clearcoat:.12,clearcoatRoughness:.52});
    const edge=new THREE.MeshPhysicalMaterial({color:0x272b2d,roughness:.48,metalness:.58,clearcoat:.24,clearcoatRoughness:.34});
    const bronze=new THREE.MeshPhysicalMaterial({color:0xb86a37,roughness:.3,metalness:.78,clearcoat:.5,clearcoatRoughness:.18});
    const visorBlack=new THREE.MeshPhysicalMaterial({color:0x010203,roughness:.035,metalness:.68,clearcoat:1,clearcoatRoughness:.008,reflectivity:1});
    const visorShell=new THREE.MeshPhysicalMaterial({color:0x17242b,roughness:.025,metalness:.18,transparent:true,opacity:.16,transmission:.12,clearcoat:1,clearcoatRoughness:.006,depthWrite:false});
    const sole=new THREE.MeshStandardMaterial({color:0x020304,roughness:.88,metalness:.05});
    const statusGlow=new THREE.MeshBasicMaterial({color:0xffb36a});

    function add(parent,mesh,x=0,y=0,z=0){mesh.position.set(x,y,z);parent.add(mesh);return mesh;}
    function roundedBox(w,h,d,r,material){
      r=Math.min(r,w*.42,h*.42);const s=new THREE.Shape();
      s.moveTo(-w/2+r,-h/2);s.lineTo(w/2-r,-h/2);s.quadraticCurveTo(w/2,-h/2,w/2,-h/2+r);
      s.lineTo(w/2,h/2-r);s.quadraticCurveTo(w/2,h/2,w/2-r,h/2);s.lineTo(-w/2+r,h/2);
      s.quadraticCurveTo(-w/2,h/2,-w/2,h/2-r);s.lineTo(-w/2,-h/2+r);s.quadraticCurveTo(-w/2,-h/2,-w/2+r,-h/2);
      const g=new THREE.ExtrudeGeometry(s,{depth:d,bevelEnabled:true,bevelSegments:3,bevelSize:r*.24,bevelThickness:r*.24,curveSegments:7});
      g.translate(0,0,-d/2);return new THREE.Mesh(g,material);
    }
    function lathe(profile,material){return new THREE.Mesh(new THREE.LatheGeometry(profile.map(p=>new THREE.Vector2(p[0],p[1])),44),material);}
    function ring(parent,r,y,material,t=.018){const m=add(parent,new THREE.Mesh(new THREE.TorusGeometry(r,t,8,32),material),0,y,0);m.rotation.x=Math.PI/2;return m;}
    // Build a closed, UV-mapped elliptical loft from hand-authored body
    // sections. Unlike a scaled cylinder, every section can change width,
    // front/back depth and centre independently, which gives the suit an
    // anatomical silhouette while remaining one efficient indexed mesh.
    function loft(profile,segments,material,shapePower=1){
      const positions=[],uvs=[],indices=[];
      for(let i=0;i<profile.length;i++){
        const s=profile[i],v=i/(profile.length-1);
        for(let j=0;j<segments;j++){
          const u=j/segments,a=u*Math.PI*2,c=Math.cos(a),sn=Math.sin(a);
          const px=Math.sign(c)*Math.pow(Math.abs(c),shapePower)*s[1];
          const pz=Math.sign(sn)*Math.pow(Math.abs(sn),shapePower)*s[2]+(s[3]||0);
          positions.push(px,s[0],pz);uvs.push(u,v);
        }
      }
      for(let i=0;i<profile.length-1;i++)for(let j=0;j<segments;j++){
        const a=i*segments+j,b=i*segments+(j+1)%segments,c=(i+1)*segments+(j+1)%segments,d=(i+1)*segments+j;
        indices.push(a,b,d,b,c,d);
      }
      const bottom=positions.length/3;positions.push(0,profile[0][0],profile[0][3]||0);uvs.push(.5,0);
      const top=positions.length/3,last=profile.length-1;positions.push(0,profile[last][0],profile[last][3]||0);uvs.push(.5,1);
      for(let j=0;j<segments;j++){
        const next=(j+1)%segments;
        indices.push(bottom,next,j);
        indices.push(top,last*segments+j,last*segments+next);
      }
      const geometry=new THREE.BufferGeometry();
      geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
      geometry.setAttribute('uv',new THREE.Float32BufferAttribute(uvs,2));
      geometry.setIndex(indices);geometry.computeVertexNormals();geometry.computeBoundingSphere();
      return new THREE.Mesh(geometry,material);
    }
    function tapered(top,bottom,length,material,depth=.88){
      const g=new THREE.Group();
      // Muscle and garment volume change independently down the limb. The
      // slight forward bow keeps elbows and knees from reading as straight
      // mechanical pistons when the animation is at rest.
      add(g,loft([
        [0,top*.93,top*depth*.92,0],
        [-length*.12,top*1.04,top*depth, -.008],
        [-length*.38,top*.98,(top*.9)*depth,-.016],
        [-length*.68,bottom*1.08,bottom*depth*.98,-.012],
        [-length,bottom*.94,bottom*depth*.9,0]
      ],24,material,.9));
      return g;
    }
    function armorPanel(parent,w,h,d,x,y,z,rz=0,material=armor){const p=add(parent,roundedBox(w,h,d,Math.min(w,h)*.13,material),x,y,z);p.rotation.z=rz;return p;}
    function hose(points,r=.022){return new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points),30,r,8,false),flex);}

    // Narrow armored pelvis and equipment belt establish adult human proportions.
    const pelvis=add(player,lathe([[.35,0],[.44,.08],[.49,.28],[.45,.48],[.36,.56]],under),0,.92,0);pelvis.scale.z=.72;
    armorPanel(player,.7,.32,.17,0,1.13,-.24,0,armorSoft);
    const belt=add(player,new THREE.Mesh(new THREE.TorusGeometry(.45,.065,10,42),flex),0,1.48,0);belt.rotation.x=Math.PI/2;belt.scale.z=.77;
    const buckle=armorPanel(player,.28,.18,.09,0,1.48,-.43,0,edge);armorPanel(buckle,.16,.075,.018,0,0,-.062,0,armor);
    for(const side of [-1,1]){
      armorPanel(player,.22,.28,.13,side*.43,1.43,-.05,side*.06,utility);
      armorPanel(player,.17,.22,.12,side*.35,1.45,.34,side*-.04,utility);
    }

    // Continuous pressure garment with thin protective chest inserts. Keeping
    // these surfaces close to the body avoids the segmented robot silhouette.
    const torso=new THREE.Group();torso.position.set(0,1.55,0);player.add(torso);rig.torso=torso;
    const abdomen=add(torso,loft([
      [.05,.34,.245,.025],[.17,.40,.275,.025],[.38,.445,.305,.018],
      [.62,.475,.335,.005],[.84,.54,.375,-.012],[1.06,.585,.395,-.02],
      [1.25,.525,.355,-.01],[1.40,.405,.29,.015]
    ],36,under,.86));
    for(let i=0;i<3;i++)ring(torso,.405+i*.01,.24+i*.15,armorSoft,.01);
    armorPanel(torso,.3,.52,.035,-.2,1.02,-.447,-.1,armor);
    armorPanel(torso,.3,.52,.035,.2,1.02,-.447,.1,armor);
    armorPanel(torso,.41,.24,.04,0,.7,-.49,0,under);
    armorPanel(torso,.3,.17,.038,0,1.31,-.42,0,armor);
    // Floating clavicle and lower-rib shells break the flat vest surface into
    // overlapping load-bearing pieces with small expansion gaps.
    for(const side of [-1,1]){
      const clavicle=armorPanel(torso,.35,.14,.055,side*.205,1.27,-.43,side*-.16,armorSoft);
      clavicle.rotation.x=side*.018;
      for(let row=0;row<3;row++){
        const rib=armorPanel(torso,.31-row*.018,.075,.038,side*(.19+row*.008),.81-row*.105,-.445,side*(.08+row*.015),armorSoft);
        rib.rotation.x=-.04;
      }
    }
    const sternum=armorPanel(torso,.105,.58,.055,0,1.02,-.474,0,edge);
    for(let i=0;i<4;i++)add(sternum,new THREE.Mesh(new THREE.CylinderGeometry(.011,.011,.018,10),bronze),0,-.21+i*.14,-.04).rotation.x=Math.PI/2;
    // Low-profile black restraint harness over the pressure shell.
    armorPanel(torso,.055,.98,.026,-.22,.99,-.57,-.31,utility);
    armorPanel(torso,.055,.98,.026,.22,.99,-.57,.31,utility);
    armorPanel(torso,.62,.052,.026,0,.72,-.585,0,utility);
    for(const side of [-1,1]){
      const rail=armorPanel(torso,.04,.98,.02,side*.39,.96,-.575,side*-.13,utility);
      for(let i=0;i<2;i++)add(rail,new THREE.Mesh(new THREE.CylinderGeometry(.015,.015,.014,12),bronze),0,-.25+i*.5,-.025).rotation.x=Math.PI/2;
    }
    const chestModule=armorPanel(torso,.2,.25,.085,0,1.03,-.63,0,utility);
    armorPanel(chestModule,.075,.09,.018,0,.02,-.055,0,statusGlow);

    // Rounded textile shoulders, with only a thin abrasion cap.
    for(const side of [-1,1]){
      const socket=add(torso,new THREE.Mesh(new THREE.SphereGeometry(.275,32,22),under),side*.69,1.22,0);socket.scale.set(.72,1,.86);
      const cap=add(torso,new THREE.Mesh(new THREE.SphereGeometry(.34,36,24,0,Math.PI*2,0,Math.PI*.56),armorSoft),side*.73,1.3,0);cap.scale.set(.66,.34,.68);cap.rotation.z=side*.18;
    }

    // A close-fitting dark life-support spine preserves the human back shape;
    // it does not read as a large toy-like capsule from the normal chase camera.
    const pack=add(torso,new THREE.Mesh(new THREE.SphereGeometry(.5,40,28),utility),0,.84,.41);
    pack.scale.set(.5,.72,.24);
    armorPanel(torso,.24,.58,.045,0,.84,.54,0,utility);
    for(let i=-2;i<=2;i++)armorPanel(torso,.28,.022,.016,0,.58+i*.12,.57,0,edge);
    armorPanel(torso,.12,.5,.04,-.19,.84,.52,-.06,utility);
    armorPanel(torso,.12,.5,.04,.19,.84,.52,.06,utility);
    for(const side of [-1,1]){
      const nozzle=add(torso,new THREE.Mesh(new THREE.CylinderGeometry(.05,.075,.14,20),edge),side*.27,.39,.61);nozzle.rotation.x=Math.PI/2;
    }

    // Large uninterrupted visor and soft orange helmet shell. The convex oval
    // is a complete front lens rather than a partial sphere, so it stays visible
    // from normal third-person camera angles.
    const head=new THREE.Group();head.position.set(0,1.92,0);torso.add(head);rig.head=head;
    for(let i=0;i<4;i++)ring(head,.315+i*.012,-.38+i*.065,flex,.023);
    const helmet=add(head,loft([
      [-.43,.30,.27,.08],[-.34,.40,.36,.05],[-.16,.48,.43,.025],
      [.08,.50,.46,.015],[.31,.43,.405,.035],[.49,.25,.25,.06]
    ],48,armorSoft,.92));
    // A true convex half-dome replaces the former paper-thin flattened sphere.
    // Its changing surface normals produce a continuous reflected horizon and
    // retain the visor silhouette from side and three-quarter views.
    const visorGeometry=new THREE.SphereGeometry(.475,64,36,Math.PI,Math.PI,.12,Math.PI-.24);
    const visor=add(head,new THREE.Mesh(visorGeometry,visorBlack),0,.055,-.01);visor.scale.set(.94,1.04,.86);
    const glassGeometry=new THREE.SphereGeometry(.482,64,36,Math.PI,Math.PI,.12,Math.PI-.24);
    const glass=add(head,new THREE.Mesh(glassGeometry,visorShell),0,.058,-.014);glass.scale.set(.945,1.045,.865);glass.renderOrder=8;
    const visorRim=add(head,new THREE.Mesh(new THREE.TorusGeometry(.425,.027,12,64),bronze),0,.045,-.43);visorRim.scale.y=1.08;
    const brow=add(head,new THREE.Mesh(new THREE.TorusGeometry(.432,.016,10,56,Math.PI),armor),0,.06,-.438);brow.rotation.z=Math.PI;
    const reflection=new THREE.MeshBasicMaterial({color:0xffe2bf,transparent:true,opacity:.2,depthWrite:false,blending:THREE.AdditiveBlending});
    const visorGlint=add(head,new THREE.Mesh(new THREE.CircleGeometry(.12,32),reflection),-.16,.22,-.505);visorGlint.scale.set(.62,1.5,1);visorGlint.rotation.z=-.32;visorGlint.renderOrder=9;
    for(const side of [-1,1]){
      const hinge=add(head,new THREE.Mesh(new THREE.CylinderGeometry(.07,.07,.08,24),bronze),side*.45,.01,0);hinge.rotation.z=Math.PI/2;
      const temple=armorPanel(head,.07,.36,.06,side*.425,.03,-.315,side*.045,edge);temple.rotation.x=-.08;
      add(head,hose([V3(side*.35,-.28,.15),V3(side*.49,-.45,.08),V3(side*.43,-.58,-.02)]),0,0,0);
    }
    const chinGuard=armorPanel(head,.42,.105,.075,0,-.37,-.295,0,armorSoft);chinGuard.rotation.x=-.16;
    armorPanel(chinGuard,.18,.035,.025,0,0,-.055,0,bronze);
    for(const x of [-.12,.12]){
      const intake=add(head,new THREE.Mesh(new THREE.CylinderGeometry(.025,.025,.028,14),edge),x,-.31,-.39);intake.rotation.x=Math.PI/2;
    }

    // Long, human-proportioned arms with the under-suit visible at the joints.
    function arm(side){
      const sh=new THREE.Group();sh.position.set(side*.73,1.22,0);torso.add(sh);
      const upper=tapered(.215,.18,.66,under,.83);upper.rotation.z=side*.025;sh.add(upper);
      armorPanel(upper,.28,.38,.045,0,-.25,-.205,side*.025,armorSoft);ring(upper,.205,-.08,armorSoft,.012);
      armorPanel(upper,.095,.34,.038,side*.165,-.28,-.035,side*.02,utility);
      const el=new THREE.Group();el.position.set(0,-.68,0);sh.add(el);
      const elbow=add(el,new THREE.Mesh(new THREE.SphereGeometry(.19,28,18),joint));elbow.scale.set(1,.7,.88);
      for(let i=-2;i<=2;i++)ring(el,.175-Math.abs(i)*.008,i*.036,joint,.009);
      for(const flank of [-1,1]){
        const pivot=add(el,new THREE.Mesh(new THREE.CylinderGeometry(.075,.075,.035,20),edge),flank*.172,0,0);pivot.rotation.z=Math.PI/2;
        add(pivot,new THREE.Mesh(new THREE.CylinderGeometry(.034,.034,.04,16),bronze),0,.02,0).rotation.z=Math.PI/2;
      }
      const fore=tapered(.18,.145,.6,under,.82);fore.position.y=-.025;el.add(fore);
      armorPanel(el,.27,.42,.05,0,-.34,-.19,side*.02,armorSoft);
      armorPanel(el,.08,.34,.04,side*.145,-.34,-.025,side*-.02,utility);
      ring(el,.15,-.61,utility,.014);
      const glove=new THREE.Group();glove.position.set(0,-.69,-.018);el.add(glove);
      add(glove,loft([[0,.145,.12,0],[-.10,.158,.13,-.012],[-.22,.13,.105,-.025]],20,utility,.82));
      armorPanel(glove,.22,.12,.035,0,-.095,-.13,0,armorSoft);
      for(let f=0;f<4;f++){
        const finger=tapered(.024,.017,.17-(Math.abs(1.5-f)*.012),utility,.82);
        finger.position.set(-.073+f*.049,-.205,-.025);finger.rotation.x=-.09-Math.abs(1.5-f)*.018;glove.add(finger);
      }
      const thumb=tapered(.031,.02,.16,utility,.86);thumb.position.set(side*.145,-.095,-.005);thumb.rotation.z=side*-.72;thumb.rotation.x=-.22;glove.add(thumb);
      return {sh,el};
    }
    rig.armL=arm(-1);rig.armR=arm(1);rig.armL.sh.rotation.z=-.1;rig.armR.sh.rotation.z=.1;

    // Hidden tool retains the existing laser gameplay while matching the suit.
    (function buildGun(){
      const g=new THREE.Group();armorPanel(g,.17,.4,.19,0,-.12,0,0,armor);
      add(g,new THREE.Mesh(new THREE.CylinderGeometry(.045,.06,.54,22),edge),0,-.54,0);
      const muzzle=new THREE.Object3D();muzzle.position.y=-.86;g.add(muzzle);g.position.set(0,-.7,0);g.visible=false;rig.armR.el.add(g);rig.gun=g;rig.gunTip=muzzle;
    })();

    // Long legs, strapped thigh equipment, articulated knees and plated boots.
    function leg(side){
      const hip=new THREE.Group();hip.position.set(side*.245,1.18,0);player.add(hip);
      const hipJoint=add(hip,new THREE.Mesh(new THREE.SphereGeometry(.25,30,20),under));hipJoint.scale.set(1,.75,.82);
      const thigh=tapered(.25,.205,.72,under,.78);thigh.position.y=-.02;hip.add(thigh);
      armorPanel(hip,.32,.48,.05,0,-.34,-.205,side*.025,armorSoft);ring(thigh,.225,-.12,armorSoft,.011);
      const thighPouch=armorPanel(hip,.18,.32,.13,side*.19,-.37,.02,side*.04,utility);
      ring(thighPouch,.095,-.13,bronze,.012);
      const knee=new THREE.Group();knee.position.set(0,-.75,0);hip.add(knee);
      const kneeJoint=add(knee,new THREE.Mesh(new THREE.SphereGeometry(.205,28,18),joint));kneeJoint.scale.set(1,.7,.84);
      for(let i=-2;i<=2;i++)ring(knee,.19-Math.abs(i)*.008,i*.035,joint,.009);
      armorPanel(knee,.32,.25,.07,0,-.01,-.2,0,armorSoft);
      for(const flank of [-1,1]){
        const kneePivot=add(knee,new THREE.Mesh(new THREE.CylinderGeometry(.085,.085,.042,22),edge),flank*.19,-.005,0);kneePivot.rotation.z=Math.PI/2;
        add(kneePivot,new THREE.Mesh(new THREE.CylinderGeometry(.038,.038,.048,16),bronze),0,.024,0).rotation.z=Math.PI/2;
      }
      const shin=tapered(.205,.165,.67,under,.78);shin.position.y=-.035;knee.add(shin);
      armorPanel(knee,.29,.53,.05,0,-.38,-.19,0,armorSoft);ring(knee,.17,-.68,utility,.014);
      const boot=new THREE.Group();boot.position.set(0,-.79,-.08);boot.rotation.x=-.055;knee.add(boot);
      add(boot,loft([[.13,.17,.15,.08],[.02,.19,.19,.03],[-.15,.195,.205,-.02]],22,utility,.82));
      const foot=armorPanel(boot,.38,.22,.58,0,-.18,-.14,0,utility);
      const toe=add(boot,new THREE.Mesh(new THREE.SphereGeometry(.205,28,18),armorSoft),0,-.16,-.43);toe.scale.set(.94,.58,1.05);
      armorPanel(foot,.32,.11,.25,0,.025,-.27,0,armorSoft);
      armorPanel(boot,.40,.06,.66,0,-.31,-.10,0,sole);
      armorPanel(boot,.38,.14,.15,0,-.22,.22,0,sole);
      for(const sideRail of [-1,1])armorPanel(boot,.035,.17,.5,sideRail*.19,-.18,-.11,0,edge);
      for(let i=-2;i<=2;i++)add(boot,new THREE.Mesh(new THREE.BoxGeometry(.36,.03,.045),sole),0,-.35,-.1+i*.1);
      return {hip,knee};
    }
    rig.legL=leg(-1);rig.legR=leg(1);

    flame=new THREE.Group();
    const outer=add(flame,new THREE.Mesh(new THREE.ConeGeometry(.16,.82,22,1,true),new THREE.MeshBasicMaterial({color:0x547dff,transparent:true,opacity:.3,blending:THREE.AdditiveBlending,depthWrite:false})),0,-.28,0);
    const inner=add(flame,new THREE.Mesh(new THREE.ConeGeometry(.07,.52,18),new THREE.MeshBasicMaterial({color:0xeaf4ff,transparent:true,opacity:.75,blending:THREE.AdditiveBlending,depthWrite:false})),0,-.15,0);
    outer.rotation.x=inner.rotation.x=Math.PI;flame.position.set(0,-.28,.79);flame.visible=false;torso.add(flame);
  })();

  // The visible player is a genuinely rigged, authored character. Its source
  // GLB contains a 94-bone humanoid skeleton (including five articulated
  // fingers per hand) and motion-captured animation clips. No runtime vertex
  // classification or synthetic skinning is used here.
  const proceduralCharacterRoots=player.children.slice();
  let authoredSuitRoot=null,authoredSuitModel=null,authoredSuitMixer=null;
  let authoredSuitAction=null,authoredLaserTool=null;
  const authoredSuitActions={};
  const authoredSuitBones={};
  const authoredRepulsors=[];
  let characterMotion=null,repulsorBlend=0,repulsorHeat=0;
  let spacePoseBlend=0;
  const flightLocalDirection=new THREE.Vector3(),flightInverse=new THREE.Quaternion();
  const repulsorAxis=new THREE.Vector3(0,-1,0);
  const repulsorDirection=new THREE.Vector3(),repulsorPosition=new THREE.Vector3();
  const repulsorAverage=new THREE.Vector3(),repulsorFrame=new THREE.Quaternion();
  const repulsorLight=new THREE.PointLight(0x65bfff,0,8,2);
  const repulsorCool=new THREE.Color(0x65bfff),repulsorAmber=new THREE.Color(0xff993b),repulsorRed=new THREE.Color(0xff2516);
  const repulsorNozzleColor=new THREE.Color(),repulsorNozzleCool=new THREE.Color(0xd8efff);
  scene.add(repulsorLight);
  const launchPressure=window.GodmanLaunchPressure();scene.add(launchPressure);
  const launchPressureLocal=new THREE.Vector3();let launchPressurePlanet=null;

  function createAuthoredRepulsor(bone,type,side){
    if(!bone)return;
    const locator=window.GodmanRepulsorAnchor(authoredSuitRoot,bone,type);
    const fx=new THREE.Group();fx.visible=false;scene.add(fx);
    const plume=window.GodmanRepulsorPlume(type);
    const nozzle=new THREE.Mesh(new THREE.SphereGeometry(type==='hand'?.031:.044,12,8),
      new THREE.MeshBasicMaterial({color:0xd8efff,transparent:true,depthWrite:false,blending:THREE.AdditiveBlending}));
    nozzle.scale.y=.28;
    const flash=window.GodmanPropulsorFlash();
    fx.add(plume,nozzle);if(flash)fx.add(flash);
    authoredRepulsors.push({locator,fx,plume,nozzle,flash,type});
  }

  function updateAuthoredRepulsors(dt,active){
    const pressureAge=flightDynamics.launchAge-flightDynamics.launchDelay;
    launchPressure.updateBurst(pressureAge,.3+.7*flightDynamics.launchCharge);
    if(launchPressure.visible&&launchPressurePlanet){
      launchPressure.position.copy(launchPressureLocal).applyQuaternion(launchPressurePlanet.mesh.quaternion).add(launchPressurePlanet.center).sub(pos);
      repulsorDirection.copy(launchPressureLocal).normalize().applyQuaternion(launchPressurePlanet.mesh.quaternion);
      launchPressure.quaternion.setFromUnitVectors(frameScratch.localUp,repulsorDirection);
    }
    const braking=!grounded&&!earthInWater?flightBrake:0;
    repulsorBlend=damp(repulsorBlend,active?flightThrottle:braking*.65,active?8:12,dt);
    const lowFuel=1-THREE.MathUtils.smoothstep(fuel/FUEL_MAX,0,.35);
    repulsorHeat=damp(repulsorHeat,lowFuel,9,dt);
    if(!authoredRepulsors.length)return;
    // Once the exhaust has faded, its hidden locators need no bone traversal.
    const chargingBoots=grounded&&!earthInWater?(charging?charge:flightDynamics.launchQueued?flightDynamics.launchCharge:0):0;
    const ignition=flightDynamics.launchFlash;
    if(repulsorBlend<=.01&&flightDynamics.steeringThrottle<=.01&&chargingBoots<.005&&ignition<.01){
      for(const r of authoredRepulsors)r.fx.visible=false;
      repulsorLight.intensity=0;return;
    }
    player.updateMatrixWorld(true);
    repulsorAverage.set(0,0,0);
    const amber=THREE.MathUtils.smoothstep(repulsorHeat,0,.62);
    const red=THREE.MathUtils.smoothstep(repulsorHeat,.42,1);
    const brightness=1-.55*repulsorHeat;
    repulsorLight.color.copy(repulsorCool).lerp(repulsorAmber,amber).lerp(repulsorRed,red);
    repulsorNozzleColor.copy(repulsorNozzleCool).lerp(repulsorAmber,amber).lerp(repulsorRed,red);
    // Exhaust follows each actual palm/sole normal, including wrist steering.
    let count=0;
    for(const r of authoredRepulsors){
      r.locator.getWorldPosition(repulsorPosition);
      r.fx.position.copy(repulsorPosition);
      r.locator.parent.getWorldQuaternion(repulsorFrame);
      repulsorDirection.copy(r.locator.userData.exhaustAxis).applyQuaternion(repulsorFrame).normalize();
      r.fx.quaternion.setFromUnitVectors(repulsorAxis,repulsorDirection);
      const side=r.locator.parent.name.startsWith('L')?1:-1;
      const chain=characterMotion&&characterMotion.chains.find(c=>c.nodes[2]===r.locator.parent);
      const alignment=chain?window.GodmanRepulsorAim(authoredSuitRoot,r.locator.parent,r.locator.userData.exhaustAxis,chain.exhaust,repulsorDirection):1;
      r.fx.quaternion.setFromUnitVectors(repulsorAxis,repulsorDirection);
      const boot=r.type==='foot',pilot=boot?chargingBoots*.18:0;
      const burst=ignition*(boot?1:.65);
      const port=flightDynamics.coordinated&&flightDynamics.rig.ports.find(p=>p.type===r.type&&p.side===side);
      const handJet=!boot&&port?Math.min(.85,Math.sqrt(port.force.length()/8))*alignment:0;
      const steeringGlow=flightDynamics.steeringThrottle*(boot?.7:1);
      const strength=Math.max(pilot,burst*.45,handJet,boot&&flightDynamics.hoverLocked?.3:0,Math.max(repulsorBlend,steeringGlow)*(characterMotion?characterMotion.nozzleShare(r.type,side):1)*alignment);
      r.fx.visible=strength>.012||burst>.01||chargingBoots>.05;
      r.fx.scale.setScalar(1);
      const width=1+spacePoseBlend*.22+burst*1.7;
      r.plume.scale.set(width,(pilot>repulsorBlend?.08+pilot*.3:.25+strength*.95)+burst*.6,width);
      if(r.flash){
        r.flash.visible=pilot+burst+strength+chargingBoots>.01;
        r.flash.scale.setScalar(.6+burst*.8);
        const flash=r.flash.userData.material.uniforms;
        flash.heat.value=repulsorHeat;
        flash.strength.value=(pilot*1.5+chargingBoots*(boot?.2:.3)+burst*2.5+strength*.15)*brightness;
      }
      r.nozzle.scale.set(1+burst*2,.28,1+burst*2);
      r.plume.userData.material.uniforms.strength.value=strength*brightness;
      r.plume.userData.material.uniforms.heat.value=repulsorHeat;
      r.plume.userData.material.uniforms.time.value=elapsed;
      r.nozzle.material.color.copy(repulsorNozzleColor);
      r.nozzle.material.opacity=Math.min(1,strength+burst)*brightness;
      if(r.fx.visible){repulsorAverage.add(repulsorPosition);count++;}
    }
    if(count){repulsorLight.position.copy(repulsorAverage).multiplyScalar(1/count);}
    repulsorLight.intensity=count?Math.min(22,repulsorBlend*2.1+chargingBoots*3+ignition*12)*brightness:0;
  }
  function useAuthoredSuitAction(name,fade=.3,speed=1,delta=.016){
    const next=authoredSuitActions[name];
    if(!next)return;
    if(next===authoredSuitAction){
      next.timeScale=damp(next.timeScale||speed,speed,5,Math.min(.05,delta));
      return;
    }
    next.reset();
    next.timeScale=speed;
    next.setEffectiveWeight(1).play();
    if(authoredSuitAction)authoredSuitAction.crossFadeTo(next,fade,true);
    authoredSuitAction=next;
  }
  let suitLoading=!!THREE.GLTFLoader;
  function loadAuthoredAstronaut(){
    if(!THREE.GLTFLoader)return;
    const loader=new THREE.GLTFLoader();
    loader.load('assets/character/rigged-astronaut.glb?v=20261111.59',gltf=>{
      const model=gltf.scene;
      model.traverse(o=>{
        if(!o.isMesh)return;
        o.castShadow=true;o.receiveShadow=true;o.frustumCulled=false;
        const materials=Array.isArray(o.material)?o.material:[o.material];
        for(const m of materials){
          if(!m)continue;
          if(m.color&&m.map){
            // Tint the authored white fabric toward the burnt-orange suit in
            // the visual reference while retaining its baked seams, folds,
            // fasteners, normal map and roughness variation.
            m.color.set(0xc45a2a);
          }
          m.side=THREE.FrontSide;m.transparent=false;m.opacity=1;
          m.depthWrite=true;m.needsUpdate=true;
        }
      });
      model.updateMatrixWorld(true);
      const initialBox=new THREE.Box3().setFromObject(model);
      const initialSize=initialBox.getSize(new THREE.Vector3());
      const fit=4.48/Math.max(initialSize.y,.001);
      model.scale.setScalar(fit);model.updateMatrixWorld(true);
      const box=new THREE.Box3().setFromObject(model);
      const center=box.getCenter(new THREE.Vector3());
      model.position.x-=center.x;
      model.position.z-=center.z;
      model.position.y+=-.62-box.min.y;
      // The authored character faces +Z while the controller treats -Z as
      // forward. Rotate the imported visual once; physics and camera axes stay
      // untouched.
      const visual=new THREE.Group();visual.rotation.y=Math.PI;visual.add(model);
      player.add(visual);
      authoredSuitRoot=visual;authoredSuitModel=model;
      // Invisible children still participate in Three's matrix propagation.
      // Keep the fallback available but outside the active character tree.
      for(const root of proceduralCharacterRoots){root.visible=false;player.remove(root);}
      model.traverse(b=>{if(b.isBone)b.userData.motionBindQuaternion=b.quaternion.clone();});
      authoredSuitMixer=new THREE.AnimationMixer(model);
      const loadedBones=[];
      model.traverse(o=>{if(o.isBone){loadedBones.push(o);authoredSuitBones[o.name]=o;}});
      const canonicalBoneNames=['L_Arm.10','L_Elbow.11','L_Wrist.12','R_Arm.44','R_Elbow.45','R_Wrist.46',
        'L_Thigh.82','L_Knee.83','L_Ankle.84','R_Thigh.88','R_Knee.89','R_Ankle.90'];
      for(const expected of canonicalBoneNames){
        const stem=expected.slice(0,expected.lastIndexOf('.'));
        authoredSuitBones[expected]=loadedBones.find(b=>b.name===expected||b.name===expected.replace(/\./g,'_')||
          b.name===stem||b.name.startsWith(stem))||null;
      }
      for(const clip of gltf.animations){
        const key=(clip.name||'').toLowerCase();
        authoredSuitActions[key]=authoredSuitMixer.clipAction(clip);
      }
      useAuthoredSuitAction('idle',0,1);
      authoredSuitMixer.update(0);
      player.updateMatrixWorld(true);
      characterMotion=new window.GodmanCharacterMotion(visual,authoredSuitBones);
      createAuthoredRepulsor(authoredSuitBones['L_Wrist.12'],'hand',-1);
      createAuthoredRepulsor(authoredSuitBones['R_Wrist.46'],'hand',1);
      createAuthoredRepulsor(authoredSuitBones['L_Ankle.84'],'foot',-1);
      createAuthoredRepulsor(authoredSuitBones['R_Ankle.90'],'foot',1);

      // Parent the tool to the model's authored wrist bone rather than to an
      // approximation, so it follows every embedded animation exactly.
      const toolPivot=new THREE.Group();
      const wrist=authoredSuitBones['R_Wrist.46'];
      if(wrist)wrist.add(toolPivot);else visual.add(toolPivot);
      toolPivot.position.set(.01,.055,.025);toolPivot.rotation.set(0,0,-Math.PI*.5);
      const toolMat=new THREE.MeshPhysicalMaterial({color:0x15191d,roughness:.38,metalness:.62,clearcoat:.34,clearcoatRoughness:.24});
      const toolAccent=new THREE.MeshStandardMaterial({color:0xc65b28,roughness:.48,metalness:.22});
      const body=new THREE.Mesh(new THREE.BoxGeometry(.085,.20,.08),toolMat);body.position.set(0,-.10,.01);toolPivot.add(body);
      const barrel=new THREE.Mesh(new THREE.CylinderGeometry(.022,.027,.28,18),toolAccent);barrel.position.set(0,-.27,.01);toolPivot.add(barrel);
      const emitter=new THREE.Object3D();emitter.position.set(0,-.43,.01);toolPivot.add(emitter);rig.gunTip=emitter;
      authoredLaserTool=toolPivot;authoredLaserTool.visible=laserEquipped;
      shoulderFlashlight.attach(visual,authoredSuitBones);
      suitLoading=false;
      toast('Rigged astronaut · authored motion loaded');
    },undefined,error=>{
      // The handcrafted rig remains a complete offline fallback.
      suitLoading=false;authoredSuitRoot=null;authoredSuitMixer=null;
      console.error('Rigged astronaut failed to load',error);
      toast('Rigged suit unavailable · using local fallback');
    });
  }
  loadAuthoredAstronaut();
  scene.add(player);
  shoulderFlashlight.attach(player);

  // Direct sunlight supplies daytime illumination. At night the shoulder
  // spotlight lights the path, without an overhead character fill light.
  player.traverse(o => {
    if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; }
  });
  const characterKey = new THREE.DirectionalLight(0xfff4df, 1.15);
  characterKey.castShadow = true;
  characterKey.shadow.mapSize.set(1024,1024);
  characterKey.shadow.camera.left = characterKey.shadow.camera.bottom = -4.8;
  characterKey.shadow.camera.right = characterKey.shadow.camera.top = 4.8;
  characterKey.shadow.camera.near = 0.1; characterKey.shadow.camera.far = 28;
  characterKey.shadow.bias = -0.00035;
  const characterLightTarget = new THREE.Object3D();
  scene.add(characterKey,characterLightTarget);
  characterKey.target = characterLightTarget;
  const physicalLighting=new window.GodmanPhysicalLighting(THREE,renderer,CONFIG.lighting,{
    ambient:ambient,sky:skyLight,key:characterKey,headlamp:headlamp
  });

  const lightingUp=new THREE.Vector3(),lightingSun=new THREE.Vector3();
  const lightingGroundDirection=new THREE.Vector3(),lightingPlanetInverse=new THREE.Quaternion();
  const lightingGroundAlbedo=new THREE.Color();
  const moonlight=new THREE.DirectionalLight(0xd7e2f5,0);
  moonlight.visible=false;
  scene.add(moonlight);
  const observerToMoon=new THREE.Vector3(),moonToEarth=new THREE.Vector3();

  const PLAYER_FEET = 0.3;
  // Ground speed matches the retargeted suit's stride. Shared with the studio
  // so the preview and game do not show different foot-contact velocities.
  const WALK_SPEED = (window.GodmanMotionSettings||{}).walkSpeed||1.8;
  const RUN_SPEED = (window.GodmanMotionSettings||{}).runSpeed||4.4;
  const CHARGE_TIME = 5;
  const FUEL_MAX = 100;
  const FUEL_REFILL_GROUND = 60;
  const FUEL_REFILL_AIR = 30;
  const FUEL_REGEN_DELAY = 2.5;
  const C_WORLD = worldMeters(299792458);

  // ---------- State ----------
  const pos = new THREE.Vector3();
  const vel = new THREE.Vector3();
  const groundMotion = new THREE.Vector3();
  const prevPos = new THREE.Vector3();
  let grounded = true;
  let groundPlanet = earth;
  const up = V3(0, 1, 0);
  const smoothUp = V3(0, 1, 0);
  const fwdRef = V3(0, 0, -1);
  let yaw = 0, pitch = 0.3;
  let charge = 0, charging = false, chargeStartedAt=0;
  let fuel = FUEL_MAX;
  let lastThrustTime = -99;
  let camDist = 8, camDistTarget = 8;
  let terrainCameraOffset=0;
  let earthInWater = false;
  const camDir = V3(0, 0, -1);
  const activeThrustDirection=V3(0,0,-1);
  const lastFacing = V3(0, 0, -1);
  let walkPhase = 0, squash = 0, wasGrounded = true, groundSpeedNow = 0;
  let takeoffBlend = 0, landingImpact = 0, airborneTime = 0;
  let landingAge=99,landingStrength=0,swimBlend=0;
  const landingSlide=new THREE.Vector3();
  const landingPose={from:new THREE.Quaternion(),travel:new THREE.Vector3(),age:99,strength:0,flare:0,roll:false,tuck:0};
  let flightThrottle=0,flightBrake=0;
  const realScaleFlight=metersPerUnit===1;
  const flightDynamics=new window.GodmanFlightDynamics({
    jumpStages,cruiseScale:worldFactor,surfaceThrustScale:realScaleFlight?1.95:1.25
  });
  let jumpGrace = 0;
  let airCarry = null;   // the planet whose rotating frame we move in
  let lean = 0;
  let target = null;
  const autopilot=new window.GodmanAutopilot(worldFactor);
  const navOffset=new THREE.Vector3(),navFrame=new THREE.Vector3(),navVelocity=new THREE.Vector3();
  const navRadial=new THREE.Vector3(),navDeparture=new THREE.Vector3(),navLateral=new THREE.Vector3();
  const navRoute=new THREE.Vector3(),navObstacle=new THREE.Vector3();
  let navTakeoff=false,navActive=false;
  const geology=window.GodmanPlanetTerrain;
  const planetGround=new window.GodmanPlanetGround(THREE,worldMeters(1),craterDisp);
  function preparePlanetAppearance(p){
    if(p.orbit?.parent.isStar&&p.orbit.parent!==sun&&!p.isStar){
      geology.configureExoplanet(p,p.orbit.parent.luminosity,p.orbit.R/AU);
      planetGround.colorGlobe(p,p.mesh.geometry);
      if(p.atmoMesh&&p.exoplanet.sky){
        const outer=p.r+worldMeters(p.exoplanet.sky.top);
        p.atmoMesh.scale.setScalar(outer/p.atmoMesh.geometry.parameters.radius);
        p.atmoMat.uniforms.limbCos.value=Math.sqrt(1-(p.r/outer)**2);
      }
    }
    planetGround.configureWeather(p);
  }
  for(const p of planets)if(!p.emissive)preparePlanetAppearance(p);
  const cloudWorld=p=>!p.emissive&&geology.profile(p).type==='cloud';
  function navigableTarget(body){
    return !!body&&!body.catalogOnly&&!body.destroyed&&!!body.mesh;
  }
  function autoDepartureTarget(){
    return !overview&&navigableTarget(target)&&target!==groundPlanet&&!keys.ShiftLeft&&!keys.ShiftRight;
  }
  let finderOpen = false;
  let lastFire = -9;
  const asteroids = [];
  // ---------- Orbital laser (the one science-fiction tool) ----------
  let laserEquipped = false, laserFiring = false, laserBeam = null, laserGlow = null;
  let laserHeatTarget=null,laserHeat=0;
  let lastLaserDeform=-99;
  const LASER_HEAT_TIME=2.6;
  const LASER_DEFORM_INTERVAL=.16;
  function ensureLaser() {
    if (laserBeam) return;
    const g = new THREE.CylinderGeometry(1, 1, 1, 10, 1, true);
    g.translate(0, 0.5, 0); // base at origin, grows along +Y
    laserBeam = new THREE.Mesh(g, new THREE.MeshBasicMaterial({
      color: 0xffa15c, transparent: true, opacity: 0.68,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
    laserBeam.renderOrder = 999; laserBeam.frustumCulled = false; laserBeam.visible = false;
    scene.add(laserBeam);
    laserGlow = new THREE.Sprite(new THREE.SpriteMaterial({
      map: softSprite('rgba(255,235,200,1)', 'rgba(255,50,20,0.5)'),
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    laserGlow.visible = false; scene.add(laserGlow);
  }
  function toggleLaser() {
    laserEquipped = !laserEquipped; laserFiring = false;
    laserHeatTarget=null;laserHeat=0;
    const ch = document.getElementById('crosshair');
    if (ch) ch.style.borderColor = laserEquipped ? '#ff3020' : 'rgba(255,255,255,.7)';
    if (rig.gun) rig.gun.visible = laserEquipped;
    if (authoredLaserTool) authoredLaserTool.visible = laserEquipped;
    if (laserBeam) laserBeam.visible = false;
    if (laserGlow) laserGlow.visible = false;
    toast(laserEquipped?'Laser armed · hold click to fire':'Laser stowed');
  }
  const booms = [];
  let lastAtmoMat = null;
  let mouseSens = 0.0024, invertY = false;
  let overview = false, oyaw = 0, opitch = 0.5, overviewDist = 1e7, overviewZoomTarget = 1e7;

  // achievements (persisted)
  let visited = new Set(['Earth']);
  try {
    const saved = JSON.parse(localStorage.getItem('we_visited') || '[]');
    for (const n of saved) visited.add(n);
  } catch (e) {}
  function saveVisited() {
    try { localStorage.setItem('we_visited', JSON.stringify([...visited])); } catch (e) {}
  }

  // ---------- Land sampling ----------
  let earthSpawnFacing=null;
  function planetImgData(p) {
    if (p._imgData === undefined) {
      const img = p.tex.image;
      if (p.landFn && img && img.getContext) {
        try {
          p._imgData = { d: img.getContext('2d').getImageData(0, 0, img.width, img.height).data, w: img.width, h: img.height };
        } catch (e) { p._imgData = null; }
      } else p._imgData = null;
    }
    return p._imgData;
  }
  function sampleIsLand(p, n) {
    const id = planetImgData(p);
    if (!id) return true;
    tmpQ.copy(p.mesh.quaternion).invert();
    tmpV3.copy(n).applyQuaternion(tmpQ);
    const lx = tmpV3.x, ly = tmpV3.y, lz = tmpV3.z;
    const theta = Math.acos(Math.max(-1, Math.min(1, ly)));
    let phi = Math.atan2(lz, -lx);
    if (phi < 0) phi += Math.PI * 2;
    const pxl = Math.min(id.w - 1, Math.floor(phi / (Math.PI * 2) * id.w));
    const pyl = Math.min(id.h - 1, Math.floor(theta / Math.PI * id.h));
    const idx = (pyl * id.w + pxl) * 4;
    return p.landFn(id.d[idx], id.d[idx + 1], id.d[idx + 2]);
  }
  function findSpawnNormal(p) {
    const starC = nearestStarTo(p.center).center;
    const dirSun = new THREE.Vector3().copy(starC).sub(p.center).normalize();
    const n = new THREE.Vector3();
    let bestMountain=null,bestFacing=null,bestRise=-Infinity;
    const tangent=new THREE.Vector3(),side=new THREE.Vector3(),candidate=new THREE.Vector3(),neighbor=new THREE.Vector3(),axisUp=V3(0,1,0),axisX=V3(1,0,0);
    if(p===earth&&earthElevation.ready){
      // Real foothill/high-range pairs found directly in the NASA grid. Pick
      // whichever location is currently best lit, then face the measured rise.
      const sites=EARTH_MOUNTAIN_SITES;
      let chosen=null,chosenHigh=null,bestLight=-2;
      for(const s of sites){
        const lon=(s.baseLon+180)/360*Math.PI*2,lat=s.baseLat*Math.PI/180,cl=Math.cos(lat);
        const local=V3(-Math.cos(lon)*cl,Math.sin(lat),Math.sin(lon)*cl);
        const world=local.clone().applyQuaternion(earth.mesh.quaternion).normalize();
        const lonH=(s.peakLon+180)/360*Math.PI*2,latH=s.peakLat*Math.PI/180,clH=Math.cos(latH);
        const high=V3(-Math.cos(lonH)*clH,Math.sin(latH),Math.sin(lonH)*clH).applyQuaternion(earth.mesh.quaternion).normalize();
        const light=world.dot(dirSun);
        if(light>bestLight){bestLight=light;chosen=world;chosenHigh=high;}
      }
      earthSpawnFacing=chosenHigh.clone().addScaledVector(chosen,-chosenHigh.dot(chosen)).normalize();
      return chosen;
    }
    const tries=p===earth&&earthElevation.ready?9000:4000;
    for (let i = 0; i < tries; i++) {
      let x, y, z, l;
      do { x = Math.random()*2-1; y = Math.random()*2-1; z = Math.random()*2-1; l = x*x+y*y+z*z; } while (l > 1 || l < 1e-4);
      n.set(x, y, z).normalize();
      if (n.dot(dirSun) < 0.45) continue;
      if (Math.abs(n.y) > 0.75) continue;
      if(p===earth&&earthElevation.ready){
        const base=earthElevationAtWorld(n);if(base<3||base>145)continue;
        side.crossVectors(n,axisUp);if(side.lengthSq()<1e-5)side.crossVectors(n,axisX);side.normalize();
        tangent.crossVectors(side,n).normalize();
        let localHigh=base,localFacing=null;
        for(let k=0;k<12;k++){
          const a=k/12*Math.PI*2,dir=candidate.copy(tangent).multiplyScalar(Math.cos(a)).addScaledVector(side,Math.sin(a)).normalize();
          const angle=.0125;
          neighbor.copy(n).multiplyScalar(Math.cos(angle)).addScaledVector(dir,Math.sin(angle)).normalize();
          const high=earthElevationAtWorld(neighbor);
          if(high>localHigh){localHigh=high;localFacing=dir.clone();}
        }
        const rise=localHigh-base;
        if(rise>bestRise){bestRise=rise;bestMountain=n.clone();bestFacing=localFacing;}
        if(rise>230){earthSpawnFacing=localFacing;return n.clone();}
        continue;
      }
      if (sampleIsLand(p, n)) return n.clone();
    }
    if(p===earth&&bestMountain){earthSpawnFacing=bestFacing;return bestMountain;}
    return dirSun.clone();
  }


  function spawnOn(p,viewingNormal=null,viewingDirection=null) {
    terrainCameraOffset=0;
    groundPlanet = p;
    const n = viewingNormal||findSpawnNormal(p);
    const srL = surfaceR(p, n);
    pos.copy(p.center).addScaledVector(n, (srL < 0 ? p.r : srL) + PLAYER_FEET);
    prevPos.copy(pos);
    vel.set(0, 0, 0);
    groundMotion.set(0,0,0);
    flightThrottle=0;flightBrake=0;flightDynamics.reset();
    grounded = true;
    up.copy(n); smoothUp.copy(n);
    earthInWater=p===earth&&earthWaterAtWorld(n);
    swimBlend=earthInWater?1:0;landingSlide.set(0,0,0);landingAge=99;landingStrength=0;landingPose.roll=false;
    if(viewingDirection)fwdRef.copy(viewingDirection).projectOnPlane(n);
    else if(p===earth&&earthSpawnFacing)fwdRef.copy(earthSpawnFacing).addScaledVector(n,-earthSpawnFacing.dot(n)).normalize();
    else fwdRef.set(0, 0, -1).addScaledVector(n, -n.dot(fwdRef)).normalize();
    if (fwdRef.lengthSq() < 1e-6) fwdRef.set(0,Math.abs(n.y)<.9?1:0,Math.abs(n.y)<.9?0:1).projectOnPlane(n);
    fwdRef.normalize();
    lastFacing.copy(fwdRef);
    yaw = 0; pitch = 0.3; charge = 0; charging = false;
    fuel = FUEL_MAX;
    target = null;
    document.getElementById('targetBanner').style.display = 'none';
  }

  // ---------- Input ----------
  const keys = {};
  const supercell=new window.GodmanSupercell(THREE,scene,softSprite('rgba(213,215,218,.95)','rgba(141,148,156,.46)'),metersPerUnit);
  const windResponse=new THREE.Vector3();
  let earthEvent=null,earthEventsOpen=false,eventsReturnToGame=false,earthEventAim=false,restoreMoonOrbit=false;
  const earthEventAimPoint=new THREE.Vector3();
  let eventMoonOrbit=null;
  let eventViewingSite=null;
  let ownsPointerLock=false,redrawPausedScene=false;
  function clearGameplayInput(){
    for(const code of Object.keys(keys))keys[code]=false;
    charging=false;charge=0;navTakeoff=false;laserFiring=false;
    document.getElementById('chargeWrap').style.display='none';
  }
  addEventListener('blur',clearGameplayInput);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)clearGameplayInput();});
  function setUniverseAnnotationsHidden(hidden) {
    universeAnnotationsHidden = !!hidden;
    for (const line of orbitGuides) line.visible = !universeAnnotationsHidden;
    for (const entry of labels) if (entry.spr) entry.spr.visible = false;
    const marker = document.getElementById('youAreHere');
    if (marker) marker.style.display = (!universeAnnotationsHidden && overview) ? 'block' : 'none';
    toast(universeAnnotationsHidden
      ? 'Universe labels and orbit paths hidden'
      : 'Universe labels and orbit paths visible');
  }
  addEventListener('keydown', e => {
    if(!loaderHidden)return;
    if(earthEventsOpen){
      if(e.code==='Escape'||(e.code==='KeyG'&&!e.repeat)){
        closeEarthEvents();
        e.preventDefault();
      }else trapPanelFocus(e,earthEventsPanel);
      return;
    }
    if (finderOpen) {
      if (e.code === 'Escape' || (e.code === 'KeyF' && e.target !== document.getElementById('finderSearch'))) {
        closeFinder(false);
        e.preventDefault();
      }
      return;
    }
    if(gamePaused()){
      if(menuPanel){
        if(e.code==='Escape'){
          returnToMenu();
          e.preventDefault();
        }else trapPanelFocus(e,menuPanel);
      }else if(e.code==='KeyG'&&!e.repeat){
        openEarthEvents();
        e.preventDefault();
      }
      return;
    }
    if(e.code==='Escape'){
      if(!document.pointerLockElement)showPauseMenu();
      return;
    }
    if(e.code==='KeyG'&&!e.repeat){
      openEarthEvents();
      e.preventDefault();
      return;
    }
    if(e.code==='KeyV'&&!e.repeat&&earthEvent){
      if(overview)toggleOverview();
      earthEventAim=!earthEventAim;
      e.preventDefault();
      return;
    }
    if(['KeyW','KeyA','KeyS','KeyD','KeyC','KeyR','KeyT','Space'].includes(e.code))earthEventAim=false;
    if (e.code === 'KeyF' && !e.repeat) {
      openFinder();
      e.preventDefault();
      return;
    }
    if(e.code==='Space'&&!e.repeat&&grounded&&!flightDynamics.launchQueued){
      navTakeoff=autoDepartureTarget();
      charging=true;charge=0;chargeStartedAt=performance.now();
    }
    if (e.code === 'KeyR' && !e.repeat) { clearEarthEvent(); spawnOn(homePlanet()); }
    if (e.code === 'KeyT' && !e.repeat) toggleTarget();
    if (e.code === 'KeyC' && !e.repeat) toggleOverview();
    if (e.code === 'KeyH' && !e.repeat) setUniverseAnnotationsHidden(!universeAnnotationsHidden);
    if (e.code === 'KeyM' && !e.repeat) boostParker();
    keys[e.code] = true;
    if (e.code === 'Space') e.preventDefault();
  });
  addEventListener('keyup', e => {
    keys[e.code] = false;
    if(e.code==='Space')navTakeoff=false;
    if (!gamePaused() && e.code === 'Space' && charging) {
      charge=Math.min(1,(performance.now()-chargeStartedAt)/(CHARGE_TIME*1000));
      if (grounded) doJump();
      charging = false; charge = 0;
    }
  });
  addEventListener('wheel', e => {
    if (gamePaused()) return;
    earthEventAim=false;
    if (overview) {
      // Exponential wheel zoom stays consistent at planetary and human scales.
      // The four-metre minimum lets the overview travel right back to the player.
      overviewZoomTarget = Math.max(4, Math.min(worldSize(1e21),
        overviewZoomTarget * Math.exp(e.deltaY * 0.006)));
    } else {
      camDistTarget = Math.max(3, Math.min(60, camDistTarget + e.deltaY * 0.01));
    }
  }, { passive: true });
  // ---------- Music (solo piano, Interstellar-inspired) ----------
  let audioCtx = null, musicOn = true, musicNodes = null;
  function startMusic() {
    return; // sound disabled — space is silent
    if (!musicOn || musicNodes) return;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      audioCtx.resume();
      const master = audioCtx.createGain();
      master.gain.value = 0;
      master.connect(audioCtx.destination);
      master.gain.linearRampToValueAtTime(0.5, audioCtx.currentTime + 3);
      const lp = audioCtx.createBiquadFilter();
      lp.type = 'lowpass'; lp.frequency.value = 2600; lp.Q.value = 0.3;
      lp.connect(master);
      musicNodes = { master: master, lp: lp, step: 0, beat: 0, timer: null };

      // soft felt-piano voice: fundamental + quiet harmonics, fast attack, long decay
      function piano(freq, t, dur, vol) {
        const g = audioCtx.createGain();
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(vol, t + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        g.connect(lp);
        const partials = [[1, 1], [2, 0.4], [3, 0.12], [4.005, 0.05]];
        for (const p of partials) {
          const o = audioCtx.createOscillator();
          o.type = 'sine';
          o.frequency.value = freq * p[0];
          const pg = audioCtx.createGain();
          pg.gain.value = p[1];
          o.connect(pg); pg.connect(g);
          o.start(t); o.stop(t + dur + 0.1);
        }
      }

      // A-minor progression, arpeggiated like the Interstellar motif
      const A3 = 220.00, C4 = 261.63, E4 = 329.63, A4 = 440.00, B4 = 493.88, C5 = 523.25, E5 = 659.25;
      const F2 = 87.31, C3 = 130.81, G2 = 98.00, A2 = 110.00, E3 = 164.81, F3 = 174.61, G3 = 196.00;
      const bars = [
        { bass: [A2, E3], arp: [A3, C4, E4, A4, E4, C4] },
        { bass: [F2, F3], arp: [A3, C4, F3 * 2, A4, F3 * 2, C4] },
        { bass: [C3, G3], arp: [G3, C4, E4, C5, E4, C4] },
        { bass: [G2, G3], arp: [G3, B4 / 2, D_(), B4, D_(), B4 / 2] }
      ];
      function D_() { return 293.66; }
      function tick() {
        if (!musicNodes) return;
        const bar = bars[musicNodes.step % bars.length];
        const t = audioCtx.currentTime + 0.03;
        const b = musicNodes.beat % 6;
        if (b === 0) {
          piano(bar.bass[0], t, 5.5, 0.30);            // deep bass once per bar
          piano(bar.bass[1], t + 0.02, 4.5, 0.16);
        }
        piano(bar.arp[b], t, 2.8, 0.20);               // flowing arpeggio
        if (b === 3 && musicNodes.step % 2 === 1) {
          piano(bar.arp[0] * 2, t + 0.4, 2.2, 0.10);   // sparse high echo
        }
        musicNodes.beat++;
        if (musicNodes.beat % 6 === 0) musicNodes.step++;
      }
      tick();
      musicNodes.timer = setInterval(tick, 800);
    } catch (e) { /* audio unavailable */ }
  }
  function stopMusic() {
    if (!musicNodes) return;
    clearInterval(musicNodes.timer);
    const mn = musicNodes;
    musicNodes = null;
    mn.master.gain.setTargetAtTime(0, audioCtx.currentTime, 0.4);
    setTimeout(() => { try { mn.master.disconnect(); } catch (e) {} }, 2000);
  }

  // ---------- Sound effects ----------
  let noiseBuf = null;
  function ensureAudio() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume();
    if (!noiseBuf) {
      noiseBuf = audioCtx.createBuffer(1, audioCtx.sampleRate * 2, audioCtx.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
  }
  function sfxWhoosh(dur) {
    return; // sound disabled
    try {
      ensureAudio();
      const t = audioCtx.currentTime;
      const src2 = audioCtx.createBufferSource();
      src2.buffer = noiseBuf; src2.loop = true;
      const bp = audioCtx.createBiquadFilter();
      bp.type = 'bandpass'; bp.Q.value = 0.8;
      bp.frequency.setValueAtTime(180, t);
      bp.frequency.exponentialRampToValueAtTime(950, t + dur);
      const g = audioCtx.createGain();
      g.gain.setValueAtTime(0.001, t);
      g.gain.exponentialRampToValueAtTime(0.35, t + dur * 0.85);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.25);
      src2.connect(bp); bp.connect(g); g.connect(audioCtx.destination);
      src2.start(t); src2.stop(t + dur + 0.3);
    } catch (e) {}
  }
  function sfxBoom() {
    return; // sound disabled
    try {
      ensureAudio();
      const t = audioCtx.currentTime;
      const src2 = audioCtx.createBufferSource();
      src2.buffer = noiseBuf;
      const lp = audioCtx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(900, t);
      lp.frequency.exponentialRampToValueAtTime(60, t + 1.4);
      const g = audioCtx.createGain();
      g.gain.setValueAtTime(0.8, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
      src2.connect(lp); lp.connect(g); g.connect(audioCtx.destination);
      const o = audioCtx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(80, t);
      o.frequency.exponentialRampToValueAtTime(28, t + 1.2);
      const g2 = audioCtx.createGain();
      g2.gain.setValueAtTime(0.5, t);
      g2.gain.exponentialRampToValueAtTime(0.0001, t + 1.3);
      o.connect(g2); g2.connect(audioCtx.destination);
      src2.start(t); src2.stop(t + 1.7);
      o.start(t); o.stop(t + 1.4);
    } catch (e) {}
  }

  // ---------- Menu ----------
  const overlay = document.getElementById('overlay');
  const menuButtons = document.getElementById('menuButtons');
  let menuPanel=null;
  const finderEl = document.getElementById('finder');
  const finderSearch = document.getElementById('finderSearch');
  const finderResults = document.getElementById('finderResults');
  const panels = { panelAch: document.getElementById('panelAch'), panelSet: document.getElementById('panelSet'), panelInfo: document.getElementById('panelInfo') };
  const earthEventsPanel=document.getElementById('earthEvents');
  const earthEventsList=document.getElementById('eventsList');
  const earthEventsButton=document.getElementById('btnEarthEvents');
  const earthEventStatus=document.getElementById('earthEventStatus');
  const earthEventName=document.getElementById('earthEventName');
  const earthEventReadout=document.getElementById('earthEventReadout');
  const crosshair=document.getElementById('crosshair');
  const eventsClose=document.getElementById('eventsClose');
  const eventsRestore=document.getElementById('eventsRestore');
  const eventsLaunch=document.getElementById('eventsLaunch');
  const eventsLaunchLabel=document.getElementById('eventsLaunchLabel');
  const eventSiteStatus=document.getElementById('eventSiteStatus');
  const eventViewLabel=document.getElementById('eventViewLabel');
  const eventScene=document.getElementById('eventScene');
  const eventPreviewGroup=document.getElementById('eventPreviewGroup');
  const eventPreviewTitle=document.getElementById('eventPreviewTitle');
  const eventPreviewDetail=document.getElementById('eventPreviewDetail');
  const eventOptions=window.GodmanEarthEvents.events;
  const eventButtons=new Map();
  let previewedEvent=eventOptions[0];
  const settingsBody=document.getElementById('settingsBody');
  const settingsTabs=[...panels.panelSet.querySelectorAll('[role=tab]')];

  function gamePaused(){return overlay.style.display!=='none'||finderOpen||earthEventsOpen;}
  function canUseEarthEvents(){
    return !earth.destroyed&&!moon.destroyed&&(grounded?groundPlanet===earth:
      Math.abs(pos.distanceTo(earth.center)-earth.r)<worldMeters(120000));
  }
  function trapPanelFocus(event,panel){
    if(event.code!=='Tab')return;
    const items=[...panel.querySelectorAll('button:not([disabled]):not([hidden]),input,select')]
      .filter(element=>element.tabIndex>=0&&element.getClientRects().length>0);
    const next=event.shiftKey?items.at(-1):items[0];
    const edge=event.shiftKey?items[0]:items.at(-1);
    if(next&&(document.activeElement===edge||!panel.contains(document.activeElement))){
      event.preventDefault();
      next.focus();
    }
  }
  function activateSettingsTab(active){
    for(const tab of settingsTabs){
      const selected=tab===active;
      tab.setAttribute('aria-selected',String(selected));
      tab.tabIndex=selected?0:-1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden=!selected;
    }
    settingsBody.scrollTop=0;
  }
  for(const tab of settingsTabs){
    tab.addEventListener('click',()=>activateSettingsTab(tab));
    tab.addEventListener('keydown',event=>{
      const index=settingsTabs.indexOf(tab);
      const direction={ArrowLeft:-1,ArrowUp:-1,ArrowRight:1,ArrowDown:1}[event.key];
      if(direction===undefined&&event.key!=='Home'&&event.key!=='End')return;
      event.preventDefault();
      const next=event.key==='Home'?0:event.key==='End'?settingsTabs.length-1:
        (index+direction+settingsTabs.length)%settingsTabs.length;
      activateSettingsTab(settingsTabs[next]);
      settingsTabs[next].focus();
    });
  }
  function showMenuHome(){
    menuPanel=null;
    overlay.classList.remove('settingsOpen','consoleOpen');
    for(const panel of Object.values(panels))panel.style.display='';
    earthEventsButton.hidden=!canUseEarthEvents();
  }
  function showPauseMenu(){
    clearGameplayInput();
    overlay.style.display='flex';
    showMenuHome();
  }
  const resumeLabel=document.getElementById('resumeLabel');
  function resumeGame(){
    resumeLabel.textContent='Resume';
    showMenuHome();
    overlay.style.display='none';
    // Keyboard play remains available when an embedded browser denies lock.
    try{renderer.domElement.requestPointerLock()?.catch(()=>{});}catch(error){}
  }
  document.getElementById('btnResume').addEventListener('click',resumeGame);
  function returnToMenu(){
    const panel=menuPanel?.id;
    showMenuHome();
    if(panel)menuButtons.querySelector('[data-panel="'+panel+'"]').focus();
  }
  document.getElementById('settingsBack').addEventListener('click',returnToMenu);
  document.getElementById('settingsResume').addEventListener('click',resumeGame);
  for(const button of overlay.querySelectorAll('[data-menu-back]'))button.addEventListener('click',returnToMenu);
  for(const button of overlay.querySelectorAll('[data-menu-resume]'))button.addEventListener('click',resumeGame);
  earthEventsButton.addEventListener('click',openEarthEvents);
  eventsClose.addEventListener('click',()=>closeEarthEvents());
  eventsLaunch.addEventListener('click',()=>selectEarthEvent(previewedEvent));
  eventsRestore.addEventListener('click',()=>{
    clearEarthEvent();
    closeEarthEvents(true);
  });
  for(const btn of menuButtons.querySelectorAll('[data-panel]')){
    btn.addEventListener('click',()=>{
      menuPanel=panels[btn.dataset.panel];
      overlay.classList.add('consoleOpen');
      if(btn.dataset.panel==='panelSet'){
        overlay.classList.add('settingsOpen');
        settingsBody.scrollTop=0;
        settingsTabs.find(tab=>tab.tabIndex===0).focus();
        return;
      }
      menuPanel.style.display='flex';
      menuPanel.querySelector('.controlBody').scrollTop=0;
      if(btn.dataset.panel==='panelAch')renderAchievements();
      menuPanel.querySelector('[data-menu-back]').focus();
    });
  }
  finderSearch.addEventListener('input',()=>renderFinder(finderSearch.value));
  finderSearch.addEventListener('keydown',e=>{
    const first=finderResults.querySelector('button');
    if(!first||e.isComposing)return;
    if(e.key==='ArrowDown'){e.preventDefault();first.focus();}
    if(e.key==='Enter'){e.preventDefault();first.click();}
  });
  finderEl.addEventListener('wheel',e=>{
    finderResults.scrollTop+=e.deltaY;
    e.preventDefault();
  },{passive:false});
  document.addEventListener('pointerlockchange',()=>{
    const locked=document.pointerLockElement===renderer.domElement;
    const released=ownsPointerLock&&!locked;
    ownsPointerLock=locked;
    if(locked&&!earthEventsOpen&&!finderOpen){
      overlay.style.display='none';
      startMusic();
    }else if(released){
      clearGameplayInput();
      if(!earthEventsOpen&&!finderOpen)showPauseMenu();
    }
  });

  function openEarthEvents(){
    if(!canUseEarthEvents()){
      toast('Earth events are available near Earth');
      return;
    }
    eventsReturnToGame=!gamePaused();
    earthEventsOpen=true;
    clearGameplayInput();
    earthEventsPanel.hidden=false;
    overlay.style.display='none';
    eventsRestore.hidden=!earthEvent;
    earthEventsList.scrollTop=0;
    previewEarthEvent(earthEvent||previewedEvent);
    for(const [id,button] of eventButtons)button.setAttribute('aria-current',String(id===earthEvent?.id));
    if(document.pointerLockElement)document.exitPointerLock();
    eventButtons.get(previewedEvent.id).focus();
  }

  function closeEarthEvents(resume=eventsReturnToGame){
    earthEventsOpen=false;
    earthEventsPanel.hidden=true;
    eventViewingSite=null;
    if(resume)resumeGame();
    else{
      showPauseMenu();
      earthEventsButton.focus();
    }
  }

  function clearEarthEvent(){
    if(!earthEvent)return;
    if(earthEvent.id==='tornado')supercell.reset();
    earthEvent=null;
    earthEventAim=false;
    restoreMoonOrbit=restoreMoonOrbit||!!eventMoonOrbit;
    eventMoonOrbit=null;
    earthEventStatus.hidden=true;
  }

  function prepareEarthEventTerrain(){
    const site=eventViewingSite;
    if(!site||site.ready||performance.now()<site.startAfter)return;
    if(!earthElevation.ready||earthHydrographyLoading||earthSurfaceMapsPending)return;
    if(!site.position){
      const inverse=earth.mesh.quaternion.clone().invert();
      const local=new THREE.Vector3();
      site.normal=window.GodmanEarthEvents.viewingNormal(THREE,earth,sun,site.event,normal=>{
        local.copy(normal).applyQuaternion(inverse);
        return earthWaterLevelLocal(local)===null&&sampleEarthElevationRaster(local)<worldMeters(1600);
      });
      site.position=earth.center.clone().addScaledVector(site.normal,surfaceR(earth,site.normal)+PLAYER_FEET);
    }
    if(updateEarthSurfaceTiles(0,7,site)){
      site.ready=true;
      eventsLaunch.disabled=false;
      eventsLaunchLabel.textContent='Observe';
      eventSiteStatus.textContent='Viewing site ready';
      eventSiteStatus.dataset.ready='true';
    }
  }

  function selectEarthEvent(event){
    const site=eventViewingSite;
    if(!canUseEarthEvents()||!site?.ready||site.event!==event)return;
    site.publish=true;
    // Commit the prepared ring before spawn reads the landing surface.
    if(!updateEarthSurfaceTiles(0,7,site)){
      site.publish=false;
      site.ready=false;
      eventsLaunch.disabled=true;
      eventsLaunchLabel.textContent='Preparing site';
      eventSiteStatus.textContent='Preparing terrain…';
      eventSiteStatus.dataset.ready='false';
      return;
    }
    const model=window.GodmanEarthEvents,viewingNormal=site.normal;
    clearEarthEvent();
    earthEvent=event;
    if(overview)toggleOverview();
    const subject=event.lunarOffset!==undefined||event.crescentOffset!==undefined?moon:sun;
    const facing=subject===sun?sun.center.clone().sub(earth.center):earth.center.clone().sub(sun.center);
    if(event.crescentOffset!==undefined)facing.negate();
    spawnOn(earth,viewingNormal,facing);
    airCarry=earth;
    if(event.range){
      const previousDirection=moon.center.clone().sub(earth.center).normalize();
      model.moonPosition(THREE,event,pos,earth,sun,metersPerUnit,moon.center);
      const offset=moon.center.clone().sub(earth.center);
      moon.mesh.quaternion.premultiply(new THREE.Quaternion().setFromUnitVectors(previousDirection,offset.clone().normalize()));
      eventMoonOrbit=model.observationOrbit(THREE,moon.orbit,offset);
      moon.prevCenter.copy(moon.center);
      moon.velNow.set(0,0,0);
      if(subject===moon){
        fwdRef.copy(moon.center).sub(pos).projectOnPlane(viewingNormal).normalize();
        lastFacing.copy(fwdRef);
      }
      restoreMoonOrbit=false;
    }
    if(event.id==='tornado'){
      const inverse=earth.mesh.quaternion.clone().invert();
      const bearing=facing.clone().projectOnPlane(viewingNormal).normalize();
      supercell.observe(viewingNormal.clone().applyQuaternion(inverse),bearing.applyQuaternion(inverse),earth.r,elapsed);
    }
    earthEventAim=true;
    crosshair.style.display='none';
    camera.fov=(event.id==='sunset'||event.id==='tornado')?60:8;
    camera.updateProjectionMatrix();
    earthEventName.textContent=event.title;
    earthEventReadout.textContent='';
    earthEventStatus.hidden=false;
    closeEarthEvents(true);
  }

  function previewEarthEvent(event){
    previewedEvent=event;
    eventScene.dataset.event=event.id;
    eventPreviewGroup.textContent=event.group;
    eventPreviewTitle.textContent=event.title;
    eventPreviewDetail.textContent=event.detail;
    for(const [id,button] of eventButtons)button.setAttribute('aria-pressed',String(id===event.id));
    if(earthEventsOpen&&eventViewingSite?.event!==event){
      eventViewingSite={event,startAfter:performance.now()+90,position:null,ready:false,publish:false};
      eventsLaunch.disabled=true;
      eventsLaunchLabel.textContent='Preparing site';
      eventSiteStatus.textContent='Preparing terrain…';
      eventSiteStatus.dataset.ready='false';
    }
  }

  let eventGroup='';
  for(const event of eventOptions){
    if(event.group!==eventGroup){
      eventGroup=event.group;
      const title=document.createElement('h3');
      title.className='eventGroupTitle';
      const symbol=eventGroup==='Solar eclipses'||eventGroup==='Sun and sky'?'sun':'moon';
      title.innerHTML=`<svg class="uiIcon" aria-hidden="true" focusable="false"><use href="#icon-${symbol}"></use></svg>`;
      title.append(eventGroup);
      earthEventsList.append(title);
    }
    const button=document.createElement('button');
    button.type='button';
    button.className='earthEventChoice';
    button.dataset.event=event.id;
    const illustration=document.createElement('span');
    illustration.className='eventMini';
    illustration.setAttribute('aria-hidden','true');
    const title=document.createElement('strong');
    title.textContent=event.title;
    button.append(illustration,title);
    button.addEventListener('click',()=>previewEarthEvent(event));
    button.addEventListener('dblclick',()=>selectEarthEvent(event));
    button.addEventListener('keydown',key=>{
      if(!['ArrowUp','ArrowDown','Home','End'].includes(key.key))return;
      key.preventDefault();
      const index=eventOptions.indexOf(event),step=key.key==='ArrowUp'?-1:1;
      const next=key.key==='Home'?0:key.key==='End'?eventOptions.length-1:
        (index+step+eventOptions.length)%eventOptions.length;
      previewEarthEvent(eventOptions[next]);
      eventButtons.get(eventOptions[next].id).focus();
    });
    eventButtons.set(event.id,button);
    earthEventsList.append(button);
  }
  previewEarthEvent(previewedEvent);

  function bodyKind(p) {
    if (p.blackhole) return 'BLACK HOLE';
    if (p.bodyType) return p.bodyType;
    if (p.isStar) return 'STAR';
    if (p.name === 'Moon') return 'MOON';
    return 'PLANET';
  }
  function proceduralMilkyFinderEntries(query){
    const raw=(query||'').trim(),exact=raw.match(/^(?:mw|milky\s*way)?[\s-]*(\d{1,8})$/i),ids=[];
    if(exact){
      const id=Number(exact[1]);
      if(id>=1&&id<=MILKY_SAMPLE_COUNT)ids.push(id);
    }else if(!raw||/^(mw|milky|generated|numbered)/i.test(raw)){
      // A small deterministic window stands in for the full GPU catalogue.
      // Finder searches can address any of the 12m ids directly.
      const sx=Math.floor(pos.x/(32*LYS)),sy=Math.floor(pos.y/(32*LYS)),sz=Math.floor(pos.z/(32*LYS));
      for(let i=0;i<24;i++)ids.push(1+Math.floor(cellHash(sx,sy,sz,600+i)*MILKY_SAMPLE_COUNT));
    }
    return Array.from(new Set(ids)).map(id=>({
      name:'MW-'+String(id).padStart(8,'0'),bodyType:'NUMBERED MILKY WAY STAR',isStar:true,catalogOnly:true,
      proceduralStarId:id,r:streamedStar.r,center:milkySamplePosition(id,new THREE.Vector3()),
      searchAliases:['generated numbered star','milky way sample','procedural system']
    }));
  }
  const exoplanetLandscape={cloud:'Cloud bands',volcanic:'Volcanic plains',caldera:'Calderas',
    glacier:'Glacier fields',fracture:'Fractured ice',ice:'Ice fields',grooved:'Grooved terrain',
    desert:'Dunes and mesas',scarp:'Scarps',uplands:'Uplands and valleys'};
  const finderNames={
    Moon:['Luna','La Luna',"Earth's Moon"],Earth:['Tierra','La Tierra'],Sun:['Sol'],
    Mercury:['Mercurio'],Mars:['Marte'],Jupiter:['Júpiter'],Saturn:['Saturno'],
    Uranus:['Urano'],Neptune:['Neptuno'],Pluto:['Plutón']
  };
  function normalizeFinderText(text){
    return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'')
      .replace(/[^a-z0-9]+/g,' ').trim();
  }
  function finderScore(p,q){
    if(!q)return 0;
    const name=normalizeFinderText(p.name);
    if(name===q)return 0;
    const aliases=[...(p.searchAliases||[]),...(finderNames[p.name]||[])].map(normalizeFinderText);
    if(p.proceduralStarId){
      const numbered=q.match(/^(?:mw ?|milky ?way ?)?(\d{1,8})$/);
      if(numbered&&Number(numbered[1])===p.proceduralStarId)return 1;
    }
    if(aliases.includes(q))return 1;
    if(name.startsWith(q))return 2;
    if(name.split(' ').some(word=>word.startsWith(q)))return 3;
    if(aliases.some(alias=>alias.startsWith(q)))return 4;
    if(name.includes(q)||aliases.some(alias=>alias.includes(q)))return 5;
    const description=normalizeFinderText(bodyKind(p)+' '+(exoplanetLandscape[p.exoplanet?.type]||''));
    return description.includes(q)?6:Infinity;
  }
  function renderFinder(query) {
    const q=normalizeFinderText(query||'');
    const searchable=new Map(planets.concat(catalogStars,deepSkyObjects,proceduralMilkyFinderEntries(query)).map(p=>[p.name,p]));
    const matches=Array.from(searchable.values(),p=>({p,score:finderScore(p,q),distance:pos.distanceTo(p.center)-p.r}))
      .filter(entry=>Number.isFinite(entry.score))
      .sort((a,b)=>a.score-b.score||a.distance-b.distance||a.p.name.localeCompare(b.p.name))
      .slice(0,80).map(entry=>entry.p);
    finderResults.textContent = matches.length?'':'No matching destinations.';
    finderResults.scrollTop=0;
    for (const p of matches) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'finderResult';
      const name = document.createElement('span'); name.className = 'finderName'; name.textContent = p.name;
      const meta = document.createElement('span'); meta.className = 'finderMeta';
      const temperature=p.archiveData&&p.archiveData.eqTemp?'  ·  '+Math.round(p.archiveData.eqTemp)+' K':'';
      meta.textContent = bodyKind(p) + '  ·  ' + fmtDist(Math.max(0, pos.distanceTo(p.center) - p.r))+temperature;
      if(p.exoplanet)meta.textContent+='  ·  '+exoplanetLandscape[p.exoplanet.type]+' (simulated)';
      button.append(name, meta);
      button.addEventListener('click', () => {
        target = p.proceduralStarId ? materializeMilkySample(p.proceduralStarId) : p;
        document.getElementById('targetBanner').style.display = 'block';
        toast('Locked: ' + target.name);
        closeFinder(true);
      });
      finderResults.appendChild(button);
    }
  }
  function openFinder() {
    finderOpen = true;
    clearGameplayInput();
    finderEl.style.display = 'flex';
    overlay.style.display = 'none';
    finderSearch.value = '';
    renderFinder('');
    if (document.pointerLockElement) document.exitPointerLock();
    setTimeout(() => finderSearch.focus(), 0);
  }
  function closeFinder(resume) {
    finderOpen = false;
    finderEl.style.display = 'none';
    finderSearch.blur();
    if (resume) resumeGame();
    else showPauseMenu();
  }
  document.addEventListener('mousemove', e => {
    if (!document.pointerLockElement||gamePaused()) return;
    if(e.movementX||e.movementY)earthEventAim=false;
    if (overview) {
      oyaw += e.movementX * mouseSens;
      opitch = Math.max(-1.5, Math.min(1.5, opitch + (invertY ? -e.movementY : e.movementY) * mouseSens));
      return;
    }
    if (target) return;
    yaw += e.movementX * mouseSens;
    // Full vertical orbit remains available. Terrain intersection is handled
    // at the camera's final world position instead of limiting player input.
    pitch = Math.max(-1.45, Math.min(1.45, pitch + (invertY ? -e.movementY : e.movementY) * mouseSens));
  });
  const sensitivityInput=document.getElementById('setSens'),invertInput=document.getElementById('setInvert');
  const sensitivityValue=document.getElementById('sensitivityValue');
  try{
    sensitivityInput.value=localStorage.getItem('godman_sensitivity')||sensitivityInput.value;
    invertInput.checked=localStorage.getItem('godman_invert_y')==='true';
  }catch(error){}
  function updateLookSettings(){
    mouseSens=Number(sensitivityInput.value)/10000;
    invertY=invertInput.checked;
    sensitivityValue.value=sensitivityInput.value;
  }
  updateLookSettings();
  function saveLookSettings(){
    updateLookSettings();
    try{
      localStorage.setItem('godman_sensitivity',sensitivityInput.value);
      localStorage.setItem('godman_invert_y',String(invertY));
    }catch(error){}
  }
  sensitivityInput.addEventListener('input',saveLookSettings);
  invertInput.addEventListener('change',saveLookSettings);
  function applyGraphicsQuality(q){
    adaptiveQuality.setPreference(q);
    redrawPausedScene=true;
    characterKey.castShadow = q >= 1.5;
    shoulderFlashlight.setQuality(q);
    const shadowSize=q>=2.2?2048:1024;
    if(characterKey.shadow.mapSize.x!==shadowSize){
      characterKey.shadow.mapSize.set(shadowSize,shadowSize);
      if(characterKey.shadow.map){characterKey.shadow.map.dispose();characterKey.shadow.map=null;}
    }
  }
  document.getElementById('setQuality').addEventListener('change',e=>{
    const q=Number(e.target.value);
    applyGraphicsQuality(q);
    try{localStorage.setItem('godman_graphics_quality',String(q));}catch(error){}
  });
  terrainRangeControl.addEventListener('change',e=>{
    terrainRadiusPreference=Math.max(CONFIG.terrain.minRadius,Math.min(CONFIG.terrain.maxRadius,parseInt(e.target.value,10)||CONFIG.terrain.defaultRadius));
    earthSurfaceTiles.activeRadius=walkingTerrainRadius(terrainRadiusPreference);
    try{localStorage.setItem('godman_terrain_radius',String(terrainRadiusPreference));}catch(err){}
    const width=earthSurfaceTiles.activeRadius*2+1;
    toast('Detailed terrain: '+width+' × '+width+' chunks');
  });
  try{
    const quality=document.getElementById('setQuality'),stored=localStorage.getItem('godman_graphics_quality');
    if([...quality.options].some(option=>option.value===stored))quality.value=stored;
  }catch(error){}
  const jetSetting=document.getElementById('setBlackHoleJets');
  try{jetSetting.checked=localStorage.getItem('godman_black_hole_jets')==='true';}catch(error){}
  function updateBlackHoleJets(){
    blackhole.lensingMaterial.uniforms.jetStrength.value=jetSetting.checked?2.1:0;
  }
  updateBlackHoleJets();
  jetSetting.addEventListener('change',()=>{
    updateBlackHoleJets();
    redrawPausedScene=true;
    try{localStorage.setItem('godman_black_hole_jets',String(jetSetting.checked));}catch(error){}
  });
  const _setMusic = document.getElementById('setMusic');
  if (_setMusic) _setMusic.addEventListener('change', e => {
    musicOn = e.target.checked;
    if (musicOn && document.pointerLockElement) startMusic();
    else if (!musicOn) stopMusic();
  });
  const achievementSearch=document.getElementById('achSearch');
  const achievementList=document.getElementById('achList');
  const achievementFilters=[...document.querySelectorAll('[data-ach-filter]')];
  let achievementFilter='all';
  achievementSearch.addEventListener('input',renderAchievements);
  for(const button of achievementFilters){
    button.addEventListener('click',()=>{
      achievementFilter=button.dataset.achFilter;
      for(const filter of achievementFilters)filter.setAttribute('aria-pressed',String(filter===button));
      renderAchievements();
    });
  }

  function renderAchievements(){
    const worlds=planets.filter(body=>!body.isStar);
    const explored=worlds.filter(body=>visited.has(body.name));
    document.getElementById('achVisited').textContent=String(explored.length);
    document.getElementById('achTotal').textContent='of '+worlds.length;
    const progress=document.getElementById('achProgress');
    progress.max=Math.max(1,worlds.length);
    progress.value=explored.length;
    const knownNames=new Set(explored.map(body=>body.name));
    const latest=Array.from(visited).findLast(name=>knownNames.has(name));
    document.getElementById('achLatest').textContent=latest?'Last recorded world · '+latest:'Land on a world to record it here.';
    const query=achievementSearch.value.trim().toLowerCase();
    const entries=worlds.filter(body=>{
      const recorded=visited.has(body.name);
      return (achievementFilter==='all'||recorded===(achievementFilter==='visited'))&&
        (!query||body.name.toLowerCase().includes(query));
    }).sort((a,b)=>Number(visited.has(b.name))-Number(visited.has(a.name))||a.name.localeCompare(b.name));
    const cards=document.createDocumentFragment();
    for(const body of entries){
      const recorded=visited.has(body.name);
      const card=document.createElement('div');
      card.className='worldLogCard';
      card.dataset.recorded=String(recorded);
      const emblem=document.createElement('span');
      emblem.className='worldLogEmblem';
      emblem.dataset.earth=String(body===earth);
      emblem.setAttribute('aria-hidden','true');
      const color=Number.isInteger(body.propColor)?body.propColor:0x8b889e;
      emblem.style.setProperty('--world-tone','#'+color.toString(16).padStart(6,'0'));
      const caption=document.createElement('div');
      const name=document.createElement('strong');
      name.textContent=body.name;
      const type=document.createElement('small');
      type.textContent=bodyKind(body);
      caption.append(name,type);
      const mark=document.createElement('span');
      mark.className='worldLogMark';
      mark.textContent=recorded?'Visited':'Unvisited';
      card.append(emblem,caption,mark);
      cards.append(card);
    }
    if(!entries.length){
      const empty=document.createElement('p');
      empty.className='logEmpty';
      empty.textContent='No worlds match this filter.';
      cards.append(empty);
    }
    achievementList.replaceChildren(cards);
  }

  // ---------- Helpers ----------
  const tmpQ = new THREE.Quaternion();
  const tmpV = new THREE.Vector3();
  const tmpV2 = new THREE.Vector3();
  const tmpV3 = new THREE.Vector3();
  const tmpC = new THREE.Color();

  function damp(cur, tgt, k, dt) { return cur + (tgt - cur) * (1 - Math.exp(-k * dt)); }
  function dampAngle(cur, tgt, k, dt) {
    let delta = (tgt - cur + Math.PI) % (Math.PI * 2);
    if (delta < 0) delta += Math.PI * 2;
    delta -= Math.PI;
    return cur + delta * (1 - Math.exp(-k * dt));
  }

  const fvA = new THREE.Vector3(), fvB = new THREE.Vector3();
  function frameVel(p, at, out) {
    out.copy(p.velNow);
    if (p.spinW) {
      fvA.copy(at).sub(p.center);
      fvB.crossVectors(p.spinAxis, fvA);
      out.addScaledVector(fvB, p.spinW * TIME_SCALE);
    }
    return out;
  }

  function moveInput(h, right, out) {
    out.set(0, 0, 0);
    if (keys.KeyW) out.add(h);
    if (keys.KeyS) out.sub(h);
    if (keys.KeyD) out.add(right);
    if (keys.KeyA) out.sub(right);
    if (out.lengthSq() > 0) out.normalize();
    return out;
  }

  // The old player-following surface-chunk experiment is intentionally kept
  // unreachable during this local iteration. Earth now uses only fixed,
  // georeferenced elevation geometry; no vegetation or rocks are instantiated.
  if(false){
  // ---------- Retired Earth surface chunks ----------
  // Terrain is divided into fixed latitude/longitude cells. A cell's geometry
  // and prop seed depend only on its Earth coordinates, never on the player.
  // Nearby cells are cached and transformed with Earth's rotation, so a tree
  // stays rooted to the same place and revisiting restores the same landscape.
  const earthTerrain = {
    root:new THREE.Group(),chunks:new Map(),tileSize:220,segments:24,
    activeRadius:2,phase:0,frame:0
  };
  earthTerrain.root.visible=false;
  scene.add(earthTerrain.root);
  const etQ = new THREE.Quaternion(), etN = new THREE.Vector3(), etWorldN = new THREE.Vector3();
  const etX = new THREE.Vector3(), etZ = new THREE.Vector3(), etDir = new THREE.Vector3();
  const etUV=[0,0,0,0];
  const etSampleA = { ground:0, waterHeight:0, water:false, ocean:false, river:false, height:0 };
  const etSampleB = { ground:0, waterHeight:0, water:false, ocean:false, river:false, height:0 };
  function earthUV(nWorld) {
    etQ.copy(earth.mesh.quaternion).invert();
    etN.copy(nWorld).applyQuaternion(etQ).normalize();
    const lat=Math.asin(Math.max(-1,Math.min(1,etN.y)));
    let lon=Math.atan2(etN.z,-etN.x); if(lon<0) lon+=Math.PI*2;
    etUV[0]=lon/(Math.PI*2);etUV[1]=0.5-lat/Math.PI;etUV[2]=lon;etUV[3]=lat;return etUV;
  }
  function earthOceanAtUV(u,v,nWorld) {
    const wd=earth._waterData;
    if(wd){
      const x=Math.min(wd.w-1,Math.max(0,(u*wd.w)|0));
      const y=Math.min(wd.h-1,Math.max(0,(v*wd.h)|0));
      const i=(y*wd.w+x)*4;
      return (wd.d[i]+wd.d[i+1]+wd.d[i+2])/3>72;
    }
    return !sampleIsLand(earth,nWorld);
  }
  function earthSurfaceSample(nWorld,out) {
    const uv=earthUV(nWorld), lon=uv[2], lat=uv[3];
    const ocean=earthOceanAtUV(uv[0],uv[1],nWorld);
    const large=0.5+0.5*Math.sin(lon*31+Math.sin(lat*19)*2.1)*Math.cos(lat*27-lon*13);
    const ridge=Math.pow(Math.max(0,1-Math.abs(Math.sin(lon*118+Math.sin(lat*83)*2.7))),3.2);
    const detail=0.5+0.28*Math.sin(lon*920+lat*710)+0.16*Math.sin(lon*2410-lat*1780)+0.06*Math.sin(lon*6900+lat*5120);
    let h=1.2+large*8+Math.max(0,detail)*10+ridge*(28+large*82)
      +Math.sin(lon*4180+lat*3270)*3.8+Math.sin(lon*8120-lat*6540)*1.7;
    const riverSignal=Math.abs(Math.sin(lon*5750+Math.sin(lat*2860)*1.8+Math.sin(lon*730)*0.7));
    const river=!ocean&&riverSignal<0.042&&h<58;
    out.ocean=ocean; out.river=river; out.water=ocean||river; out.height=h;
    if(ocean){ out.ground=-12-large*18; out.waterHeight=0; }
    else if(river){ out.waterHeight=Math.max(0.45,h-1.15); out.ground=out.waterHeight-1.6; }
    else { out.ground=h; out.waterHeight=h; }
    return out;
  }
  const earthGroundTex=canvasTex((x,w,h)=>{
    x.fillStyle='#566448'; x.fillRect(0,0,w,h);
    for(let i=0;i<7000;i++){
      const g=45+((Math.random()*70)|0); x.fillStyle='rgb('+((g*.78)|0)+','+g+','+((g*.55)|0)+')';
      const s=1+Math.random()*3; x.fillRect(Math.random()*w,Math.random()*h,s,s);
    }
  },512,512);
  earthGroundTex.wrapS=earthGroundTex.wrapT=THREE.RepeatWrapping; earthGroundTex.repeat.set(28,28);
  earthGroundTex.anisotropy=Math.min(8,renderer.capabilities.getMaxAnisotropy());
  const earthTerrainMat=new THREE.MeshStandardMaterial({map:earthGroundTex,vertexColors:true,roughness:0.96,metalness:0});
  const earthWaterMat=new THREE.MeshPhysicalMaterial({color:0x176da0,roughness:0.13,metalness:0,transparent:true,opacity:0.73,clearcoat:1,clearcoatRoughness:0.08,depthWrite:false,side:THREE.DoubleSide});
  const treeTrunkMat=new THREE.MeshStandardMaterial({color:0x4b321f,roughness:1});
  const treeFoliageTex=canvasTex((x,w,h)=>{
    x.clearRect(0,0,w,h);x.strokeStyle='rgba(70,48,28,.78)';x.lineWidth=7;x.beginPath();x.moveTo(w*.5,h);x.lineTo(w*.5,h*.28);x.stroke();
    const cols=['#173d22','#245c2e','#36743b','#4f8444'];
    for(let i=0;i<150;i++){const yy=h*.08+Math.random()*h*.72;const spread=Math.sin((yy/h)*Math.PI)*w*.44;const xx=w*.5+(Math.random()*2-1)*spread;const r=8+Math.random()*20;x.globalAlpha=.35+Math.random()*.55;x.fillStyle=cols[(Math.random()*cols.length)|0];x.beginPath();x.ellipse(xx,yy,r,r*(.55+Math.random()*.55),Math.random()*6.28,0,Math.PI*2);x.fill();}
    x.globalAlpha=1;
  },256,256);treeFoliageTex.encoding=THREE.sRGBEncoding;
  const treeLeafMat=new THREE.MeshStandardMaterial({map:treeFoliageTex,color:0xffffff,roughness:0.94,transparent:true,alphaTest:.24,side:THREE.DoubleSide});
  const rockMat=new THREE.MeshStandardMaterial({color:0x77736c,roughness:0.92});
  const earthGrassMat=new THREE.PointsMaterial({color:0x8dae62,size:.16,sizeAttenuation:true});
  function crossedFoliageGeometry(){
    const p=[],uv=[],idx=[];let base=0;
    for(let k=0;k<3;k++){const a=k*Math.PI/3,c=Math.cos(a)*1.45,s=Math.sin(a)*1.45;p.push(-c,-2,-s,c,-2,s,-c,2,-s,c,2,s);uv.push(0,0,1,0,0,1,1,1);idx.push(base,base+1,base+2,base+1,base+3,base+2);base+=4;}
    const g=new THREE.BufferGeometry();g.setAttribute('position',new THREE.Float32BufferAttribute(p,3));g.setAttribute('uv',new THREE.Float32BufferAttribute(uv,2));g.setIndex(idx);g.computeVertexNormals();return g;
  }
  function earthDirectionAt(anchorN,q,x,z,out){
    etX.set(1,0,0).applyQuaternion(q); etZ.set(0,0,1).applyQuaternion(q);
    return out.copy(anchorN).addScaledVector(etX,x/earth.r).addScaledVector(etZ,z/earth.r).normalize();
  }
  function disposeEarthChunk(chunk){
    earthTerrain.root.remove(chunk.group);
    chunk.group.traverse(o=>{if(o.geometry)o.geometry.dispose();});
  }
  function buildEarthChunk(ix,iy){
    const step=earthTerrain.tileSize/earth.r;
    const lonCells=Math.ceil(Math.PI*2/step),latCells=Math.ceil(Math.PI/step);
    ix=((ix%lonCells)+lonCells)%lonCells;iy=Math.max(0,Math.min(latCells-1,iy));
    const key=ix+':'+iy;
    if(earthTerrain.chunks.has(key))return earthTerrain.chunks.get(key);
    const lon=(ix+.5)*step,lat=-Math.PI*.5+(iy+.5)*step;
    const centerLocal=V3(-Math.cos(lon)*Math.cos(lat),Math.sin(lat),Math.sin(lon)*Math.cos(lat)).normalize();
    const centerWorld=centerLocal.clone().applyQuaternion(earth.mesh.quaternion).normalize();
    const q=new THREE.Quaternion().setFromUnitVectors(V3(0,1,0),centerWorld);
    const anchor=earthSurfaceSample(centerWorld,etSampleA);
    const anchorHeight=anchor.water?anchor.waterHeight:anchor.ground;
    const group=new THREE.Group();group.name='Earth terrain '+key;earthTerrain.root.add(group);
    const R=earthTerrain.tileSize*.535,S=earthTerrain.segments,N=S+1;
    const positions=new Float32Array(N*N*3),colors=new Float32Array(N*N*3),indices=[];
    const waterCells=[],color=new THREE.Color();
    for(let j=0;j<N;j++)for(let i=0;i<N;i++){
      const x=-R+i/S*R*2,z=-R+j/S*R*2,k=(j*N+i)*3;
      earthDirectionAt(centerWorld,q,x,z,etDir);const s=earthSurfaceSample(etDir,etSampleA);
      positions[k]=x;positions[k+1]=s.ground-anchorHeight;positions[k+2]=z;
      if(s.ocean)color.setRGB(.09,.12,.1);else if(s.height>78)color.setRGB(.55,.53,.49);else if(s.height>45)color.setRGB(.34,.39,.28);else color.setRGB(.25,.44,.22);
      colors[k]=color.r;colors[k+1]=color.g;colors[k+2]=color.b;
    }
    for(let j=0;j<S;j++)for(let i=0;i<S;i++){
      const a=j*N+i,b=a+1,c=a+N,d=c+1;indices.push(a,c,b,b,c,d);
      const x=-R+(i+.5)/S*R*2,z=-R+(j+.5)/S*R*2;
      earthDirectionAt(centerWorld,q,x,z,etDir);const s=earthSurfaceSample(etDir,etSampleA);
      if(s.water)waterCells.push([x,z,s.waterHeight-anchorHeight,R*2/S*1.08]);
    }
    const geo=new THREE.BufferGeometry();geo.setAttribute('position',new THREE.BufferAttribute(positions,3));geo.setAttribute('color',new THREE.BufferAttribute(colors,3));geo.setIndex(indices);geo.computeVertexNormals();
    const terrainMesh=new THREE.Mesh(geo,earthTerrainMat);terrainMesh.receiveShadow=true;terrainMesh.castShadow=true;group.add(terrainMesh);
    let waterMesh=null;
    if(waterCells.length){
      const wp=new Float32Array(waterCells.length*12),wi=[];let v=0;
      for(const c of waterCells){const h=c[3]*.5;wp.set([c[0]-h,c[2]+.08,c[1]-h,c[0]+h,c[2]+.08,c[1]-h,c[0]-h,c[2]+.08,c[1]+h,c[0]+h,c[2]+.08,c[1]+h],v*3);wi.push(v,v+2,v+1,v+1,v+2,v+3);v+=4;}
      const wg=new THREE.BufferGeometry();wg.setAttribute('position',new THREE.BufferAttribute(wp,3));wg.setIndex(wi);wg.computeVertexNormals();waterMesh=new THREE.Mesh(wg,earthWaterMat);waterMesh.renderOrder=4;group.add(waterMesh);
    }
    let seed=(Math.imul(ix+1,73856093)^Math.imul(iy+1,19349663))|0;
    const rnd=()=>{seed=(Math.imul(seed,1664525)+1013904223)|0;return(seed>>>0)/4294967296;};
    const maxTrees=42,maxRocks=14;
    const trunks=new THREE.InstancedMesh(new THREE.CylinderGeometry(.12,.2,2.2,7),treeTrunkMat,maxTrees);
    const crowns=new THREE.InstancedMesh(crossedFoliageGeometry(),treeLeafMat,maxTrees);
    const rocks=new THREE.InstancedMesh(new THREE.DodecahedronGeometry(.7,0),rockMat,maxRocks);
    const dummy=new THREE.Object3D();let tc=0,rc=0;
    for(let tries=0;tries<240&&(tc<maxTrees||rc<maxRocks);tries++){
      const x=(rnd()*2-1)*R*.93,z=(rnd()*2-1)*R*.93;
      earthDirectionAt(centerWorld,q,x,z,etDir);const s=earthSurfaceSample(etDir,etSampleA),y=s.ground-anchorHeight;
      if(!s.water&&s.height<67&&tc<maxTrees&&rnd()>.28){
        const scale=.72+rnd()*1.15;dummy.position.set(x,y+1.05*scale,z);dummy.rotation.set(0,rnd()*Math.PI*2,0);dummy.scale.set(scale,scale,scale);dummy.updateMatrix();trunks.setMatrixAt(tc,dummy.matrix);
        dummy.position.y=y+(2.45+.45*rnd())*scale;dummy.scale.set(scale*(.8+rnd()*.35),scale*(1+rnd()*.45),scale*(.8+rnd()*.35));dummy.updateMatrix();crowns.setMatrixAt(tc,dummy.matrix);tc++;
      }else if(!s.water&&rc<maxRocks&&rnd()>.6){dummy.position.set(x,y+.35,z);dummy.rotation.set(rnd()*1.2,rnd()*6.28,rnd()*.5);const rs=.35+rnd()*1.4;dummy.scale.set(rs,rs*(.45+rnd()*.5),rs);dummy.updateMatrix();rocks.setMatrixAt(rc++,dummy.matrix);}
    }
    trunks.count=crowns.count=tc;rocks.count=rc;trunks.castShadow=crowns.castShadow=true;trunks.receiveShadow=crowns.receiveShadow=rocks.receiveShadow=true;group.add(trunks,crowns,rocks);
    const grassPos=[];for(let i=0;i<190;i++){const x=(rnd()*2-1)*R,z=(rnd()*2-1)*R;earthDirectionAt(centerWorld,q,x,z,etDir);const s=earthSurfaceSample(etDir,etSampleA);if(!s.water&&s.height<60)grassPos.push(x,s.ground-anchorHeight+.08,z);}
    const gg=new THREE.BufferGeometry();gg.setAttribute('position',new THREE.Float32BufferAttribute(grassPos,3));group.add(new THREE.Points(gg,earthGrassMat));
    const chunk={key,ix,iy,group,centerLocal,anchorHeight,waterMesh,lastUsed:earthTerrain.frame};
    earthTerrain.chunks.set(key,chunk);return chunk;
  }
  function updateEarthTerrain(dt){
    earthTerrain.frame++;earthTerrain.phase+=dt;
    const altitude=pos.distanceTo(earth.center)-earth.r,active=!earth.destroyed&&altitude<2500;
    earthTerrain.root.visible=active;if(!active)return;
    const worldN=etWorldN.copy(pos).sub(earth.center).normalize();
    etQ.copy(earth.mesh.quaternion).invert();const localN=etN.copy(worldN).applyQuaternion(etQ).normalize();
    let lon=Math.atan2(localN.z,-localN.x);if(lon<0)lon+=Math.PI*2;const lat=Math.asin(Math.max(-1,Math.min(1,localN.y)));
    const step=earthTerrain.tileSize/earth.r,lonCells=Math.ceil(Math.PI*2/step),latCells=Math.ceil(Math.PI/step);
    const cx=Math.floor(lon/step),cy=Math.floor((lat+Math.PI*.5)/step),wanted=new Set(),missing=[];
    for(const ch of earthTerrain.chunks.values())ch.group.visible=false;
    for(let dy=-earthTerrain.activeRadius;dy<=earthTerrain.activeRadius;dy++)for(let dx=-earthTerrain.activeRadius;dx<=earthTerrain.activeRadius;dx++){
      const ix=((cx+dx)%lonCells+lonCells)%lonCells,iy=Math.max(0,Math.min(latCells-1,cy+dy)),key=ix+':'+iy;wanted.add(key);
      const chunk=earthTerrain.chunks.get(key);if(chunk){chunk.group.visible=true;chunk.lastUsed=earthTerrain.frame;}else missing.push({ix,iy,d:dx*dx+dy*dy});
    }
    missing.sort((a,b)=>a.d-b.d);
    const buildBudget=earthTerrain.chunks.size?2:1;
    for(let i=0;i<Math.min(buildBudget,missing.length);i++){const c=buildEarthChunk(missing[i].ix,missing[i].iy);c.group.visible=true;c.lastUsed=earthTerrain.frame;wanted.add(c.key);}
    for(const chunk of earthTerrain.chunks.values())if(chunk.group.visible){
      const wn=etDir.copy(chunk.centerLocal).applyQuaternion(earth.mesh.quaternion).normalize();
      chunk.group.quaternion.setFromUnitVectors(V3(0,1,0),wn);
      chunk.group.position.copy(earth.center).addScaledVector(wn,earth.r+chunk.anchorHeight).sub(pos);
      if(chunk.waterMesh)chunk.waterMesh.position.y=Math.sin(earthTerrain.phase*1.35)*.045;
    }
    if(earthTerrain.chunks.size>64){
      const old=[...earthTerrain.chunks.values()].filter(c=>!wanted.has(c.key)).sort((a,b)=>a.lastUsed-b.lastUsed);
      while(earthTerrain.chunks.size>56&&old.length){const c=old.shift();disposeEarthChunk(c);earthTerrain.chunks.delete(c.key);}
    }
  }
  }

  // ---------- Earth walking-scale terrain ----------
  // Fixed latitude/longitude tiles add metre-scale relief near the player.
  // They are children of the rotating Earth, so camera movement never changes
  // their world coordinates. The deterministic height function is also used
  // by collision, and every tile sits slightly above the orbital globe.
  const EARTH_SEA_LEVEL=.42;
  let earthHydrography=null,earthHydrographyLoading=true;
  const earthInlandSample={kind:0};
  const earthHydrographyReady=window.GodmanEarthHydrography.load('assets/earth/hydrography.bin?v=20261111.48')
    .then(data=>{earthHydrography=data;})
    .catch(error=>console.warn(error))
    .finally(()=>{earthHydrographyLoading=false;});
  // Approximate reef regions guided by NOAA Coral Reef Watch station areas.
  // Reef shapes and depths within these areas are generated by the game.
  const earthReefRegions=[
    [-16.5,146.8,4.6],[-21,151,4.4],[-24,153,2.5],[19,-87.3,3.1],[24.6,-80.6,1.7],
    [24,-76.5,3.4],[18.2,-66.2,2.1],[18,-76.8,2.3],[4,73.2,4.2],[-4.6,55.6,2.8],
    [20,38.4,4.3],[27.1,34.7,2.7],[-8.6,118,5],[-4,129,5.7],[-6,150,5],
    [-17.8,178,4.1],[20.5,-156.3,2.4],[-21.4,165.8,3.7],[10,122,5],[21.4,-86.8,1.3],
    [-18.7,42.5,3.5],[-7,39.7,4],[-20.2,57.5,2.1],[-17.6,-149.5,2.4],[17.5,146,4.5]
  ].map(([latitude,longitude,radius])=>{
    const lat=THREE.MathUtils.degToRad(latitude),phi=THREE.MathUtils.degToRad(longitude+180);
    return {axis:V3(-Math.cos(phi)*Math.cos(lat),Math.sin(lat),Math.sin(phi)*Math.cos(lat)),
      edge:Math.cos(THREE.MathUtils.degToRad(radius)),inner:Math.cos(THREE.MathUtils.degToRad(radius*.55))};
  });
  const earthSurfaceTiles={
    tiles:new Map(),tileSize:earthTileSize,lodSegments:fullScaleTerrain?[256,128,64,32,16,8]:[128,64,32,16,8],
    activeRadius:walkingTerrainRadius(terrainRadiusPreference),frame:0,
    committedKeys:new Set(),committedCenter:new THREE.Vector3(0,1,0),committedSignature:'',
    pendingKeys:new Set(),pendingCenter:new THREE.Vector3(0,1,0),pendingSignature:'',
    pendingBuilds:[],nextBuild:0,tileTask:null
  };
  const earthTileQ=new THREE.Quaternion(),earthTileN=new THREE.Vector3();
  function earthHash3(x,y,z){
    let h=Math.imul(x|0,374761393)^Math.imul(y|0,668265263)^Math.imul(z|0,2147483647);
    h=Math.imul(h^(h>>>13),1274126177);return((h^(h>>>16))>>>0)/4294967295;
  }
  function earthValueNoise3(x,y,z){
    const ix=Math.floor(x),iy=Math.floor(y),iz=Math.floor(z),fx=x-ix,fy=y-iy,fz=z-iz;
    const sx=fx*fx*(3-2*fx),sy=fy*fy*(3-2*fy),sz=fz*fz*(3-2*fz),mix=(a,b,t)=>a+(b-a)*t;
    const a=mix(earthHash3(ix,iy,iz),earthHash3(ix+1,iy,iz),sx),b=mix(earthHash3(ix,iy+1,iz),earthHash3(ix+1,iy+1,iz),sx);
    const c=mix(earthHash3(ix,iy,iz+1),earthHash3(ix+1,iy,iz+1),sx),d=mix(earthHash3(ix,iy+1,iz+1),earthHash3(ix+1,iy+1,iz+1),sx);
    return mix(mix(a,b,sy),mix(c,d,sy),sz);
  }
  function earthRasterPixel(id,n){
    const theta=Math.acos(Math.max(-1,Math.min(1,n.y)));let phi=Math.atan2(n.z,-n.x);if(phi<0)phi+=Math.PI*2;
    const x=Math.min(id.w-1,Math.max(0,Math.floor(phi/(Math.PI*2)*id.w))),y=Math.min(id.h-1,Math.max(0,Math.floor(theta/Math.PI*id.h)));
    return (y*id.w+x)*4;
  }
  function earthCoastDistance(n){
    if(earth.coast){
      let phi=Math.atan2(n.z,-n.x);
      if(phi<0)phi+=Math.PI*2;
      const theta=Math.acos(Math.max(-1,Math.min(1,n.y)));
      return window.GodmanTerrainSurface.coastDistance(earth.coast,phi/(Math.PI*2),theta/Math.PI);
    }
    const wd=earth._waterData;
    if(wd){const k=earthRasterPixel(wd,n);return (wd.d[k]+wd.d[k+1]+wd.d[k+2])/3>86?-Infinity:Infinity;}
    const id=earth._surfaceData||planetImgData(earth);
    if(!id)return sampleEarthElevationRaster(n)<.35?-Infinity:Infinity;
    const k=earthRasterPixel(id,n),r=id.d[k],g=id.d[k+1],b=id.d[k+2];
    return b>58&&b>r*1.18&&b>g*1.06&&b-r>16?-Infinity:Infinity;
  }
  function sampleEarthInlandWater(n){
    if(!earthHydrography)return earthInlandSample;
    const longitude=Math.atan2(-n.z,n.x)*180/Math.PI;
    const latitude=Math.asin(Math.max(-1,Math.min(1,n.y)))*180/Math.PI;
    return earthHydrography.sample(longitude,latitude,earthInlandSample);
  }
  function earthRiverLevel(level,coast){
    const upstream=THREE.MathUtils.smoothstep(coast,0,worldMeters(2800));
    return THREE.MathUtils.lerp(EARTH_SEA_LEVEL,worldMeters(level),upstream);
  }
  function earthInlandLevel(inland,coast){
    return inland.kind===1?worldMeters(inland.level):earthRiverLevel(inland.level,coast);
  }
  function earthWaterLevelLocal(n,coast=earthCoastDistance(n),inland=sampleEarthInlandWater(n)){
    if(inland.kind===1&&inland.bank<=0)return earthInlandLevel(inland,coast);
    if(coast<0)return EARTH_SEA_LEVEL;
    return inland.kind&&inland.bank<=0?earthInlandLevel(inland,coast):null;
  }
  function inlandBankElevation(inland,dryElevation,coast){
    const level=earthInlandLevel(inland,coast);
    const riverLevel=Number.isFinite(inland.riverDistance)?earthRiverLevel(inland.riverLevel,coast):level;
    return window.GodmanEarthHydrography.bankElevation(inland,dryElevation,level,metersPerUnit,riverLevel);
  }
  function earthReefAt(n,coast){
    if(coast>=0||coast<-worldSize(7800)||Math.abs(n.y)>.57)return 0;
    let habitat=0;
    for(const region of earthReefRegions){
      const alignment=n.dot(region.axis);
      if(alignment>region.edge)habitat=Math.max(habitat,THREE.MathUtils.smoothstep(alignment,region.edge,region.inner));
    }
    if(habitat===0)return 0;
    const x=n.x*earth.r,y=n.y*earth.r,z=n.z*earth.r;
    const patches=earthValueNoise3(x/560,y/560,z/560)*.7+earthValueNoise3(x/125,y/125,z/125)*.3;
    const offshore=-coast/worldFactor;
    return habitat*THREE.MathUtils.smoothstep(patches,.48,.76)*
      THREE.MathUtils.smoothstep(offshore,5,75)*(1-THREE.MathUtils.smoothstep(offshore,2100,7800));
  }
  function sampleEarthRegionalSurface(n){
    const base=sampleEarthElevationRaster(n),coast=earthCoastDistance(n);
    const inland=sampleEarthInlandWater(n);
    const water=earthWaterLevelLocal(n,coast,inland);
    if(water!==null)return water;
    const ground=window.GodmanTerrainSurface.coastElevation(coast,base,0,EARTH_SEA_LEVEL,worldFactor);
    return inland.kind?inlandBankElevation(inland,ground,coast):ground;
  }
  function earthWaterAtWorld(nWorld){
    earthTileQ.copy(earth.mesh.quaternion).invert();earthTileN.copy(nWorld).applyQuaternion(earthTileQ).normalize();
    return earthWaterLevelLocal(earthTileN)!==null;
  }
  function earthFineReliefLocal(n,baseElevation,coast=earthCoastDistance(n),reef=earthReefAt(n,coast),inland=sampleEarthInlandWater(n)){
    if(!earthElevation.ready)return .18;
    const coastElevation=window.GodmanTerrainSurface.coastElevation;
    if(inland.kind&&inland.bank<=0&&(inland.kind===1||coast>=0)){
      const bed=inlandBankElevation(inland,baseElevation,coast);
      const bedBlend=inland.kind===1?1:THREE.MathUtils.smoothstep(coast,0,worldMeters(300));
      return THREE.MathUtils.lerp(EARTH_SEA_LEVEL,bed,bedBlend)-baseElevation;
    }
    if(coast<0){
      const x=n.x*earth.r,y=n.y*earth.r,z=n.z*earth.r;
      const bed=coastElevation(coast,0,0,EARTH_SEA_LEVEL,worldFactor);
      const depth=EARTH_SEA_LEVEL-bed;
      const relief=(earthValueNoise3(x/95,y/95,z/95)-.5)*Math.min(depth*.42,2.4*worldFactor);
      const reefLift=THREE.MathUtils.smoothstep(reef,.12,.69)*.95;
      return EARTH_SEA_LEVEL-THREE.MathUtils.lerp(depth-relief,Math.min(depth,.85*worldFactor),reefLift)-baseElevation;
    }
    const x=n.x*earth.r,y=n.y*earth.r,z=n.z*earth.r;
    const continental=earthValueNoise3(x/1500,y/1500,z/1500);
    const rangeRidge=1-Math.abs(continental*2-1);
    const midRidge=1-Math.abs(earthValueNoise3(x/480,y/480,z/480)*2-1);
    const foothill=earthValueNoise3(x/135,y/135,z/135);
    const fine=earthValueNoise3(x/38,y/38,z/38),micro=earthValueNoise3(x/11,y/11,z/11);
    const reliefRange=sampleEarthRuggednessLocal(n);
    const rugged=Math.max(0,Math.min(1,(reliefRange/worldFactor-5)/135));
    const highland=Math.max(0,Math.min(1,(baseElevation/worldFactor-18)/210));
    // Every fixed land coordinate receives a persistent ridge hierarchy. Real
    // ruggedness still controls the largest relief, but low-ruggedness regions
    // now become foothill country instead of an empty flat plane.
    const continentalMountain=.28+.18*continental;
    const mountainMask=Math.max(continentalMountain,rugged,highland*.42);
    const ranges=mountainMask*(Math.pow(rangeRidge,3.15)*72+Math.pow(midRidge,2.35)*24+foothill*8.5);
    const lowland=(1-mountainMask)*(1.2+Math.pow(rangeRidge,2)*5.5+foothill*3.2);
    const regionalLift=Math.pow(earthValueNoise3(x/4200,y/4200,z/4200),2.2)*(8+mountainMask*28);
    const relief=lowland+ranges+regionalLift+fine*(1.4+mountainMask*3.6)+micro*(.45+mountainMask*1.2);
    const ground=coastElevation(coast,baseElevation,relief,EARTH_SEA_LEVEL,worldFactor);
    return (inland.kind?inlandBankElevation(inland,ground,coast):ground)-baseElevation;
  }
  function stormGroundHeight(n){
    const base=sampleEarthElevationRaster(n);
    return base+earthFineReliefLocal(n,base)+earthCraterDispLocal(n);
  }
  function earthFineReliefWorld(nWorld){
    if(!earthElevation.ready)return 0;
    earthTileQ.copy(earth.mesh.quaternion).invert();earthTileN.copy(nWorld).applyQuaternion(earthTileQ).normalize();
    return earthFineReliefLocal(earthTileN,sampleEarthElevationRaster(earthTileN));
  }
  function earthCraterDispLocal(nLocal){
    if(!earth.craters||earth.craters.length===0)return 0;
    let displacement=0;
    for(const cr of earth.craters)displacement+=craterDisp(cr,nLocal.distanceTo(cr.n)*earth.r);
    return Math.max(displacement,-earth.r*.998);
  }
  const earthMeltSample={strength:0,birth:-1000};
  function sampleEarthMeltLocal(nLocal,out=earthMeltSample){
    out.strength=0;out.birth=-1000;
    if(!earth.craters)return out;
    for(const cr of earth.craters){
      if(!cr.laser)continue;
      const t=nLocal.distanceTo(cr.n)*earth.r/cr.R;
      if(t>=1.18)continue;
      const strength=1-THREE.MathUtils.smoothstep(t,.72,1.18);
      if(strength>out.strength)out.strength=strength;
      out.birth=Math.max(out.birth,cr.lastHeat||0);
    }
    return out;
  }
  function earthSurfaceRadiusWorld(nWorld,solidOnly){
    earthTileQ.copy(earth.mesh.quaternion).invert();earthTileN.copy(nWorld).applyQuaternion(earthTileQ).normalize();
    if(!solidOnly){
      const waterLevel=earthWaterLevelLocal(earthTileN);
      if(waterLevel!==null)return earth.r+waterLevel;
    }
    if(!earth.craters?.length){
      const contact=earthLoadedSurfaceRadius(earthTileN);
      if(contact!==null)return contact;
    }
    const base=sampleEarthElevationRaster(earthTileN);
    return earth.r+base+earthFineReliefLocal(earthTileN,base);
  }
  function earthAlbedoLocal(n,out){
    const id=earth._surfaceData||planetImgData(earth);
    if(!id)return false;
    let phi=Math.atan2(n.z,-n.x);if(phi<0)phi+=Math.PI*2;
    const fx=phi/(Math.PI*2)*id.w-.5,fy=Math.acos(Math.max(-1,Math.min(1,n.y)))/Math.PI*(id.h-1);
    const x=Math.floor(fx),y=Math.floor(fy),u=fx-x,v=fy-y;
    const x0=(x+id.w)%id.w,x1=(x0+1)%id.w,y1=Math.min(id.h-1,y+1),d=id.d;
    for(let channel=0;channel<3;channel++){
      const top=d[(y*id.w+x0)*4+channel]*(1-u)+d[(y*id.w+x1)*4+channel]*u;
      const bottom=d[(y1*id.w+x0)*4+channel]*(1-u)+d[(y1*id.w+x1)*4+channel]*u;
      const value=(top*(1-v)+bottom*v)/255;
      if(channel===0)out.r=value;else if(channel===1)out.g=value;else out.b=value;
    }
    out.convertSRGBToLinear();return true;
  }
  const earthTilePlanetInverse={value:new THREE.Matrix3()},earthTileRotation=new THREE.Matrix4();
  const earthTerrainTime={value:0};
  const earthGroundDetail={value:window.GodmanEarthGround.makeDetailTexture(THREE)};
  earthGroundDetail.value.anisotropy=Math.min(4,renderer.capabilities.getMaxAnisotropy());
  const earthTileMat=new THREE.MeshStandardMaterial({vertexColors:true,roughness:.96,metalness:0,
    emissive:earthSurfaceEmission,emissiveIntensity:earthSurfaceEmissionIntensity});
  earthTileMat.extensions={derivatives:true};
  setEarthTerrainCoverage(earthTileMat,'detail');
  earthTileMat.onBeforeCompile=shader=>{
    shader.uniforms.earthTileMorph=earthTileMorph;
    shader.uniforms.earthTileCenter=earthSurfaceCutaway.center;
    shader.uniforms.earthTileRadius={value:earth.r};
    shader.uniforms.earthTileChordSq=earthCameraCutaway;
    shader.uniforms.earthTileDetail=earthSurfaceCutaway.detail;
    shader.uniforms.earthTerrainTime=earthTerrainTime;
    shader.uniforms.earthTilePlanetInverse=earthTilePlanetInverse;
    shader.uniforms.earthGroundDetail=earthGroundDetail;
    shader.uniforms.earthFlightGroundStrength=earthFlightGroundStrength;
    shader.uniforms.earthHeightScale={value:worldFactor};
    shader.vertexShader=shader.vertexShader
      .replace('#include <common>',`#include <common>
        varying vec3 vEarthDirection;
        varying vec4 vEarthGround,vEarthCoast;
        varying float vEarthMeltStrength,vEarthMeltBirth;
        uniform float earthTileMorph,earthTileRadius,earthTileChordSq;
        uniform vec3 earthTileCenter;
        attribute float earthGlobeDelta;
        attribute float earthMeltStrength,earthMeltBirth;
        attribute vec3 earthDirection;
        attribute vec4 earthGround,earthCoast;`)
      .replace('#include <begin_vertex>',`#include <begin_vertex>
        vec3 offset=earthDirection-earthTileCenter;
        float rim=smoothstep(.4,1.,dot(offset,offset)/max(earthTileChordSq,1e-15));
        float morph=mix(earthTileMorph,1.,rim);
        transformed+=normalize(position+vec3(0.,earthTileRadius,0.))*earthGlobeDelta*morph;
        vEarthDirection=earthDirection;
        vEarthGround=earthGround;
        vEarthCoast=earthCoast;
        vEarthMeltStrength=earthMeltStrength;
        vEarthMeltBirth=earthMeltBirth;`);
    shader.fragmentShader=shader.fragmentShader
      .replace('#include <common>',`#include <common>
        varying vec3 vEarthDirection;
        varying vec4 vEarthGround,vEarthCoast;
        varying float vEarthMeltStrength,vEarthMeltBirth;
        uniform vec3 earthTileCenter;
        uniform float earthTileChordSq,earthTileDetail,earthTerrainTime,earthTileRadius;
        ${window.GodmanEarthGround.detailGLSL}
        ${fullScaleTerrain?`uniform float earthFlightGroundStrength;
          ${window.GodmanEarthGround.flightDetailGLSL}`:''}`)
      .replace('#include <clipping_planes_fragment>',`#include <clipping_planes_fragment>
        vec3 groundRadial=normalize(vEarthDirection);
        vec3 earthOffset=groundRadial-earthTileCenter;
        float earthDistanceSq=dot(earthOffset,earthOffset);
        if(earthDistanceSq>earthTileChordSq)discard;`)
      .replace('#include <color_fragment>',`#include <color_fragment>
        vec3 groundPoint=groundRadial*(earthTileRadius+vEarthGround.w);
        vec3 groundNormal=earthTilePlanetInverse*inverseTransformDirection(vNormal,viewMatrix);
        vec3 region=earthTerrainRegion(groundPoint,groundRadial);
        float earthSnow, earthIce, earthBump;
        vec3 satellite=diffuseColor.rgb;
        vec3 detailed=earthSurfaceAlbedo(satellite,vEarthGround,groundRadial,groundNormal,region,earthSnow,earthIce,earthBump);
        float fadeSpan=max(earthTileChordSq*.54,1e-12);
        float tileDetail=earthTileDetail*smoothstep(0.,fadeSpan,earthTileChordSq-earthDistanceSq);
        ${fullScaleTerrain?`if(earthFlightGroundStrength>0. && tileDetail<.99){
          vec4 flightGround=vec4(groundPoint,vEarthGround.w);
          float land=smoothstep(0.,35.,vEarthGround.w);
          satellite=mix(satellite,earthFlightAlbedo(satellite,flightGround,land,groundNormal,region),earthFlightGroundStrength);
        }`:''}
        diffuseColor.rgb=mix(satellite,detailed,tileDetail);
        float coastalGrain=clamp(region.g*.55+dot(detailed,vec3(.2126,.7152,.0722))*.6,0.,1.);
        float tropical=1.-smoothstep(.25,.58,abs(groundRadial.y));
        vec3 sand=mix(vec3(.43,.34,.22),vec3(.73,.59,.36),tropical);
        sand*=mix(.63,1.14,coastalGrain)*mix(.59,1.,smoothstep(.42,2.7,vEarthGround.w));
        vec3 wetland=mix(vec3(.084,.102,.054),vec3(.055,.135,.082),tropical)*mix(.65,1.26,coastalGrain);
        vec3 cliff=mix(vec3(.13,.108,.089),vec3(.36,.317,.254),coastalGrain);
        vec3 seabed=mix(vec3(.066,.11,.12),vec3(.48,.59,.42),vEarthCoast.w)*mix(.75,1.2,coastalGrain);
        diffuseColor.rgb=mix(diffuseColor.rgb,sand,vEarthCoast.x);
        diffuseColor.rgb=mix(diffuseColor.rgb,wetland,vEarthCoast.y);
        diffuseColor.rgb=mix(diffuseColor.rgb,cliff,vEarthCoast.z);
        diffuseColor.rgb=mix(diffuseColor.rgb,seabed,1.-smoothstep(.30,.46,vEarthGround.w));
        earthBump*=tileDetail;
        earthSnow*=tileDetail;
        float earthMeltAge=max(0.0,earthTerrainTime-vEarthMeltBirth);
        float earthMeltHeat=exp(-earthMeltAge/18.0)*vEarthMeltStrength;
        diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.018,.014,.013),vEarthMeltStrength*.9);
        diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.42,.055,.008),earthMeltHeat*.42);`)
      .replace('#include <normal_fragment_maps>',`#include <normal_fragment_maps>
        normal=earthGroundNormal(normal,-vViewPosition,earthBump*(1.-vEarthMeltStrength));`)
      .replace('#include <roughnessmap_fragment>',`#include <roughnessmap_fragment>
        roughnessFactor=mix(mix(roughnessFactor,mix(.84,.51,earthIce),earthSnow),.34,vEarthMeltStrength);`)
      .replace('#include <metalnessmap_fragment>','#include <metalnessmap_fragment>\nmetalnessFactor=mix(metalnessFactor,.08,vEarthMeltStrength);')
      .replace('#include <emissivemap_fragment>','#include <emissivemap_fragment>\ntotalEmissiveRadiance+=vec3(1.25,.16,.012)*earthMeltHeat*(.35+.65*sin(earthTerrainTime*2.7+vEarthMeltStrength*19.0)*sin(earthTerrainTime*2.7+vEarthMeltStrength*19.0));');
  };
  earthTileMat.customProgramCacheKey=()=> 'earth-ground-coast-v1';
  const earthWaterTime={value:0},earthWaterDaylight={value:0};
  const earthWaterMat=new THREE.MeshPhysicalMaterial({
    color:0xffffff,roughness:.27,metalness:0,transparent:true,opacity:.84,
    clearcoat:.72,clearcoatRoughness:.16,reflectivity:.3,depthWrite:false,side:THREE.DoubleSide
  });
  earthWaterMat.onBeforeCompile=shader=>{
    shader.uniforms.earthWaterTime=earthWaterTime;
    shader.uniforms.earthWaterDaylight=earthWaterDaylight;
    shader.uniforms.earthWaterSkyTint={value:skyLight.color};
    shader.uniforms.earthTilePlanetInverse=earthTilePlanetInverse;
    shader.uniforms.earthWaterCenter=earthSurfaceCutaway.center;
    shader.uniforms.earthWaterCutaway=earthCameraCutaway;
    shader.uniforms.earthWaterScale={value:Math.sqrt(worldFactor)};
    shader.uniforms.earthWaterMetresPerUnit={value:metersPerUnit};
    shader.vertexShader=shader.vertexShader
      .replace('#include <common>',`#include <common>
        uniform float earthWaterTime;
        attribute float earthWaterDepth;
        attribute float earthWaterInland;
        attribute vec3 earthDirection;
        attribute vec4 earthCoast;
        varying vec3 vEarthWaterDirection;
        varying vec4 vEarthWater;
        varying float vEarthInlandWater;`)
      .replace('#include <begin_vertex>',`#include <begin_vertex>
        vEarthWaterDirection=earthDirection;
        vEarthWater=vec4(earthWaterDepth,earthCoast.w,uv);
        vEarthInlandWater=earthWaterInland;
        float earthWave=(sin(uv.x*.034+earthWaterTime*1.15)+sin(uv.y*.052-earthWaterTime*.87)+sin((uv.x+uv.y)*.019+earthWaterTime*.63))*.018;
        transformed+=objectNormal*earthWave*smoothstep(0.,1.,earthWaterDepth);`);
    shader.fragmentShader=shader.fragmentShader
      .replace('#include <common>',`#include <common>
        uniform vec3 earthWaterCenter,earthWaterSkyTint;
        uniform mat3 earthTilePlanetInverse;
        uniform float earthWaterCutaway,earthWaterTime,earthWaterScale,earthWaterMetresPerUnit,earthWaterDaylight;
        varying vec3 vEarthWaterDirection;
        varying vec4 vEarthWater;
        varying float vEarthInlandWater;`)
      .replace('#include <color_fragment>',`#include <color_fragment>
        vec3 radial=normalize(vEarthWaterDirection);
        vec3 offset=radial-earthWaterCenter;
        float edge=earthWaterCutaway-dot(offset,offset);
        float depth=vEarthWater.x*mix(1./earthWaterScale,earthWaterMetresPerUnit,vEarthInlandWater);
        if(edge<0.||depth<=-.015)discard;
        float shallow=1.-smoothstep(.15,10.,depth);
        float tropical=1.-smoothstep(.27,.57,abs(radial.y));
        vec3 ocean=mix(vec3(.018,.092,.145),vec3(.012,.142,.21),tropical);
        vec3 shelf=mix(vec3(.044,.225,.20),vec3(.055,.48,.40),tropical);
        ocean=mix(ocean,vec3(.028,.100,.112),vEarthInlandWater);
        shelf=mix(shelf,vec3(.095,.202,.147),vEarthInlandWater);
        float wave=sin(vEarthWater.z*.052+vEarthWater.w*.038-earthWaterTime*1.9);
        float foam=(1.-smoothstep(.08,.46,depth+wave*.08))*smoothstep(0.,.045,depth);
        diffuseColor.rgb=mix(ocean,shelf,max(shallow,vEarthWater.y*.88));
        vec2 ripplePhase=vEarthWater.zw*.11;
        float rippleFade=1.-smoothstep(.2,.9,max(fwidth(ripplePhase.x),fwidth(ripplePhase.y)));
        float ripples=sin(dot(ripplePhase,vec2(.94,.35))-earthWaterTime*.85)*
          sin(dot(ripplePhase,vec2(-.22,1.33))+earthWaterTime*.63);
        diffuseColor.rgb*=1.+ripples*rippleFade*.025*vEarthInlandWater;
        diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.64,.78,.74),foam*mix(.68,.22,vEarthInlandWater));
        float clearOpacity=mix(.43,.59,vEarthInlandWater);
        diffuseColor.a=mix(clearOpacity,.96,smoothstep(.04,16.,depth))*
          smoothstep(-.015,.15,depth)*smoothstep(0.,max(earthWaterCutaway*.075,1e-10),edge);`)
      .replace('#include <normal_fragment_begin>',`#include <normal_fragment_begin>
        // Waves perturb the reflected sunlight. Fade slopes at subpixel
        // distances so they don't shimmer when the camera moves.
        vec2 wavePhase=vEarthWater.zw*.33;
        float waveFilter=1.-smoothstep(.25,.8,max(fwidth(wavePhase.x),fwidth(wavePhase.y)));
        vec2 windWave=vec2(.91,.38),crossWave=vec2(-.27,1.21);
        vec2 slope=(.013*windWave*cos(dot(wavePhase,windWave)-earthWaterTime*1.25)
          +.007*crossWave*cos(dot(wavePhase,crossWave)+earthWaterTime*.9))*waveFilter;
        vec3 waterRadial=normalize(vEarthWaterDirection);
        vec3 east=vec3(waterRadial.z,0.,-waterRadial.x);
        float latitudeScale=max(length(east),.001);
        east/=latitudeScale;
        vec3 north=cross(waterRadial,east);
        vec3 localSlope=east*slope.x/max(latitudeScale,.35)+north*slope.y;
        normal=normalize(normal-mat3(viewMatrix)*(localSlope*earthTilePlanetInverse));
        float waterFacing=clamp(abs(dot(normal,normalize(vViewPosition))),0.,1.);
        float waterFresnel=pow(1.-waterFacing,4.);
        vec3 inlandReflection=mix(vec3(.20,.36,.49),earthWaterSkyTint*.54,.48);
        vec3 skyReflection=mix(vec3(.055,.23,.32),inlandReflection,vEarthInlandWater);
        float reflection=waterFresnel*mix(.42,.66*earthWaterDaylight,vEarthInlandWater);
        diffuseColor.rgb=mix(diffuseColor.rgb,skyReflection,reflection);`)
      .replace('#include <roughnessmap_fragment>',`#include <roughnessmap_fragment>
        roughnessFactor=mix(roughnessFactor,.23,vEarthInlandWater);`);
  };
  earthWaterMat.customProgramCacheKey=()=> 'earth-water-inland-v3';
  const terrainSurface=new window.GodmanTerrainSurface(THREE,earth.r,n=>{
    const base=sampleEarthElevationRaster(n);
    return earth.r+base+earthFineReliefLocal(n,base)+earthCraterDispLocal(n);
  });
  function* createEarthSurfaceTile(ix,iy,lonCells,latCells,lod,key=ix+':'+iy+':'+lod){
    if(earthSurfaceTiles.tiles.has(key))return earthSurfaceTiles.tiles.get(key);
    const lonStep=Math.PI*2/lonCells,latStep=Math.PI/latCells,lon0=ix*lonStep,lat0=-Math.PI*.5+iy*latStep;
    const lonC=lon0+lonStep*.5,latC=lat0+latStep*.5,cl=Math.cos(latC),center=V3(-Math.cos(lonC)*cl,Math.sin(latC),Math.sin(lonC)*cl).normalize();
    const anchorBase=sampleEarthElevationRaster(center),anchor=earth.r+anchorBase+earthFineReliefLocal(center,anchorBase);
    const q=new THREE.Quaternion().setFromUnitVectors(V3(0,1,0),center),qi=q.clone().invert(),S=earthSurfaceTiles.lodSegments[lod],N=S+1;
    const positions=new Float32Array(N*N*3),localDirs=new Float64Array(N*N*3),baseRadii=new Float64Array(N*N),normals=new Float32Array(N*N*3),meltStrengths=new Float32Array(N*N),meltBirths=new Float32Array(N*N),waterDepths=new Float32Array(N*N),uvs=new Float32Array(N*N*2),colors=new Float32Array(N*N*3),indices=new (N*N>65535?Uint32Array:Uint16Array)(S*S*6),waterIndices=[];
    const globeDeltas=new Float32Array(N*N);
    const waterLevels=new Float32Array(N*N),inlandWater=new Float32Array(N*N);
    const groundCoords=new Float32Array(N*N*4);
    const coastalBiomes=new Float32Array(N*N*4);
    const groundOrigin=window.GodmanEarthGround.groundOrigin(center.clone().multiplyScalar(anchor),new THREE.Vector3());
    meltBirths.fill(-1000);
    const dir=new THREE.Vector3(),point=new THREE.Vector3(),normal=new THREE.Vector3(),col=new THREE.Color();
    const longitudes=new Float64Array(N),cosLon=new Float64Array(N),sinLon=new Float64Array(N);
    for(let i=0;i<N;i++){
      const column=ix+i/S;
      const lon=column*lonStep,wrapped=column===lonCells?0:lon;
      longitudes[i]=lon;
      cosLon[i]=-Math.cos(wrapped);
      sinLon[i]=Math.sin(wrapped);
    }
    for(let j=0;j<N;j++){
      const row=iy+j/S,lat=-Math.PI*.5+row*latStep;
      const pole=row===0||row===latCells;
      const cosLat=pole?0:Math.cos(lat),sinLat=pole?(row===0?-1:1):Math.sin(lat);
      for(let i=0;i<N;i++){
        const k=j*N+i;
        if(pole)dir.set(0,sinLat,0);
        else dir.set(cosLon[i]*cosLat,sinLat,sinLon[i]*cosLat).normalize();
        const base=sampleEarthElevationRaster(dir),coast=earthCoastDistance(dir);
        const inland=sampleEarthInlandWater(dir),inlandKind=inland.kind;
        const surfaceLevel=earthWaterLevelLocal(dir,coast,inland);
        const water=surfaceLevel!==null;
        const inlandShore=inlandKind!==0&&(coast>=0||inlandKind===1&&inland.bank<=0);
        const reef=inlandShore?0:earthReefAt(dir,coast);
        const baseRadius=earth.r+base+earthFineReliefLocal(dir,base,coast,reef,inland);
        const rr=baseRadius+earthCraterDispLocal(dir);
        globeDeltas[k]=sampleEarthElevationLocal(dir)-(baseRadius-earth.r);
        const waterLevel=surfaceLevel??(inlandShore?earthInlandLevel(inland,coast):EARTH_SEA_LEVEL);
        // Keep dry bank vertices outside the water contour, including where
        // the underlying coarse elevation raster falls below a lake level.
        waterLevels[k]=water?waterLevel:Math.min(waterLevel,rr-earth.r-.02);
        inlandWater[k]=inlandShore?1:0;
        const shore=coast/worldFactor;
        if(!water&&inlandShore){
          const shoreDistance=inland.bank;
          const shoreWidth=inlandKind===1?135:62;
          const sediment=1-THREE.MathUtils.smoothstep(shoreDistance,5,shoreWidth);
          const moisture=earthValueNoise3(dir.x*earth.r/260,dir.y*earth.r/260,dir.z*earth.r/260);
          coastalBiomes[k*4]=sediment*(.48+.32*moisture);
          coastalBiomes[k*4+1]=(1-sediment)*(1-THREE.MathUtils.smoothstep(shoreDistance,shoreWidth,shoreWidth*3))*(.16+.28*moisture);
        }else if(!water&&shore<240){
          const steep=THREE.MathUtils.smoothstep(base/worldFactor,18,110);
          const sheltered=earthValueNoise3(dir.x*earth.r/2600,dir.y*earth.r/2600,dir.z*earth.r/2600);
          const wetland=(1-steep)*THREE.MathUtils.smoothstep(sheltered,.46,.72)*
            THREE.MathUtils.smoothstep(shore,15,65)*(1-THREE.MathUtils.smoothstep(shore,75,205));
          coastalBiomes[k*4]=(1-steep)*(1-wetland)*(1-THREE.MathUtils.smoothstep(shore,12,75+sheltered*55));
          coastalBiomes[k*4+1]=wetland;
          coastalBiomes[k*4+2]=steep*(1-THREE.MathUtils.smoothstep(shore,20,190));
        }
        coastalBiomes[k*4+3]=reef;
        localDirs[k*3]=dir.x;localDirs[k*3+1]=dir.y;localDirs[k*3+2]=dir.z;baseRadii[k]=baseRadius;
        window.GodmanEarthGround.writeGroundVertex(groundCoords,k,dir,rr,earth.r,groundOrigin);
        const melt=sampleEarthMeltLocal(dir);meltStrengths[k]=melt.strength;meltBirths[k]=melt.birth;
        point.copy(dir).multiplyScalar(rr).addScaledVector(center,-anchor).applyQuaternion(qi);
        positions[k*3]=point.x;positions[k*3+1]=point.y;positions[k*3+2]=point.z;
        // Shared edges sample the same continuous slope at every LOD.
        // Interior normals will use the positions this tile already sampled.
        if(i===0||i===S||j===0||j===S){
          terrainSurface.normal(dir,rr,normal).applyQuaternion(qi).toArray(normals,k*3);
        }
        waterDepths[k]=waterLevels[k]-(rr-earth.r);
        uvs[k*2]=longitudes[i]*earth.r;uvs[k*2+1]=lat*earth.r;
        if(water)col.setRGB(.018,.045,.055);else if(!earthAlbedoLocal(dir,col)){
          if(base<2)col.setRGB(.055,.11,.16);else if(base>500)col.setRGB(.48,.48,.45);else if(base>300)col.setRGB(.25,.24,.21);else if(base>150)col.setRGB(.17,.21,.14);else if(Math.abs(lat)>.85)col.setRGB(.24,.25,.21);else col.setRGB(.12,.23,.1);
        }
        colors[k*3]=col.r;colors[k*3+1]=col.g;colors[k*3+2]=col.b;
      }
      yield;
    }
    const east=new THREE.Vector3(),north=new THREE.Vector3();
    for(let j=1;j<S;j++){
      for(let i=1;i<S;i++){
        const k=j*N+i;
        east.fromArray(positions,(k+1)*3).sub(point.fromArray(positions,(k-1)*3));
        north.fromArray(positions,(k+N)*3).sub(point.fromArray(positions,(k-N)*3));
        normal.crossVectors(east,north).normalize().toArray(normals,k*3);
      }
      yield;
    }
    for(let j=0;j<S;j++){
      for(let i=0;i<S;i++){
        const a=j*N+i,b=a+1,c=a+N,d=c+1,k=(j*S+i)*6;
        indices[k]=a;indices[k+1]=b;indices[k+2]=c;indices[k+3]=b;indices[k+4]=d;indices[k+5]=c;
        if(Math.max(waterDepths[a],waterDepths[b],waterDepths[c])>0)waterIndices.push(a,b,c);
        if(Math.max(waterDepths[b],waterDepths[d],waterDepths[c])>0)waterIndices.push(b,d,c);
      }
      yield;
    }
    const geo=new THREE.BufferGeometry();geo.setAttribute('position',new THREE.BufferAttribute(positions,3));geo.setAttribute('uv',new THREE.BufferAttribute(uvs,2));geo.setAttribute('color',new THREE.BufferAttribute(colors,3));geo.setAttribute('earthGround',new THREE.BufferAttribute(groundCoords,4));geo.setAttribute('earthMeltStrength',new THREE.BufferAttribute(meltStrengths,1));geo.setAttribute('earthMeltBirth',new THREE.BufferAttribute(meltBirths,1));geo.setIndex(new THREE.BufferAttribute(indices,1));geo.setAttribute('normal',new THREE.BufferAttribute(normals,3));geo.computeBoundingSphere();
    geo.setAttribute('earthGlobeDelta',new THREE.BufferAttribute(globeDeltas,1));
    geo.setAttribute('earthDirection',new THREE.BufferAttribute(new Float32Array(localDirs),3));
    geo.setAttribute('earthCoast',new THREE.BufferAttribute(coastalBiomes,4));
    const group=new THREE.Group();group.position.copy(center).multiplyScalar(anchor);group.quaternion.copy(q);group.name='Earth surface '+key;
    const mesh=new THREE.Mesh(geo,earthTileMat);mesh.castShadow=shoulderFlashlight.light.castShadow;mesh.receiveShadow=true;mesh.renderOrder=-30;group.add(mesh);
    // Downward skirts overlap neighbouring LODs. Their top edge is identical
    // to the tile border, while the lower edge hides the small gap caused when
    // a coarse neighbour interpolates over detail vertices present here.
    const perimeter=[];
    for(let i=0;i<=S;i++)perimeter.push(i);
    for(let j=1;j<=S;j++)perimeter.push(j*N+S);
    for(let i=S-1;i>=0;i--)perimeter.push(S*N+i);
    for(let j=S-1;j>0;j--)perimeter.push(j*N);
    const skirtDepth=fullScaleTerrain?latStep*earth.r/S*.67:(lod===0?2.5:lod===1?5:lod===2?9:14);
    const skirtGeo=new THREE.BufferGeometry();
    const skirtVertices=perimeter.length*2,skirtIndices=new Uint16Array(perimeter.length*6);
    for(let e=0;e<perimeter.length;e++){
      const a=e*2,b=a+1,c=((e+1)%perimeter.length)*2,d=c+1,i=e*6;
      skirtIndices[i]=a;skirtIndices[i+1]=c;skirtIndices[i+2]=b;
      skirtIndices[i+3]=c;skirtIndices[i+4]=d;skirtIndices[i+5]=b;
    }
    for(const name of ['position','normal','color','earthGround','earthDirection','earthCoast','earthMeltStrength','earthMeltBirth','earthGlobeDelta']){
      const size=geo.attributes[name].itemSize;
      skirtGeo.setAttribute(name,new THREE.BufferAttribute(new Float32Array(skirtVertices*size),size));
    }
    skirtGeo.setIndex(new THREE.BufferAttribute(skirtIndices,1));
    const skirtMesh=new THREE.Mesh(skirtGeo,earthTileMat);skirtMesh.receiveShadow=true;skirtMesh.renderOrder=-29;group.add(skirtMesh);
    let waterMesh=null;
    if(waterIndices.length){
      const waterPositions=new Float32Array(positions.length);
      for(let j=0;j<N;j++){
        for(let i=0;i<N;i++){
          const k=j*N+i;
          point.fromArray(localDirs,k*3).multiplyScalar(earth.r+waterLevels[k])
            .addScaledVector(center,-anchor).applyQuaternion(qi).toArray(waterPositions,k*3);
        }
        yield;
      }
      const wg=new THREE.BufferGeometry();
      wg.setAttribute('position',new THREE.BufferAttribute(waterPositions,3));
      wg.setAttribute('uv',geo.attributes.uv);
      wg.setAttribute('earthDirection',geo.attributes.earthDirection);
      wg.setAttribute('earthCoast',geo.attributes.earthCoast);
      wg.setAttribute('earthWaterDepth',new THREE.BufferAttribute(waterDepths,1));
      wg.setAttribute('earthWaterInland',new THREE.BufferAttribute(inlandWater,1));
      wg.setIndex(waterIndices);wg.computeVertexNormals();wg.computeBoundingSphere();
      waterMesh=new THREE.Mesh(wg,earthWaterMat);waterMesh.renderOrder=3;group.add(waterMesh);
    }
    const tile={key,ix,iy,lonCells,latCells,lod,group,mesh,skirtMesh,waterMesh,waterLevels:waterMesh?waterLevels:null,lastUsed:earthSurfaceTiles.frame,center:center.clone(),anchor,qi:qi.clone(),N,localDirs,baseRadii,groundOrigin,perimeter,skirtDepth};terrainSurface.refreshSkirt(tile);earthSurfaceTiles.tiles.set(key,tile);return tile;
  }
  const earthDeformDir=new THREE.Vector3(),earthDeformPoint=new THREE.Vector3(),earthDeformNormal=new THREE.Vector3();
  function refreshEarthTileDeformation(tile,cr){
    const tileReach=Math.PI*earth.r/tile.latCells*.78;
    if(tile.center.distanceTo(cr.n)*earth.r>cr.R*1.35+tileReach)return;
    const groundAttr=tile.mesh.geometry.attributes.earthGround;
    const attr=tile.mesh.geometry.attributes.position,normalAttr=tile.mesh.geometry.attributes.normal,meltStrengthAttr=tile.mesh.geometry.attributes.earthMeltStrength,meltBirthAttr=tile.mesh.geometry.attributes.earthMeltBirth;
    for(let k=0;k<tile.baseRadii.length;k++){
      const i=k*3;
      earthDeformDir.set(tile.localDirs[i],tile.localDirs[i+1],tile.localDirs[i+2]);
      const rr=tile.baseRadii[k]+earthCraterDispLocal(earthDeformDir);
      window.GodmanEarthGround.writeGroundVertex(groundAttr.array,k,earthDeformDir,rr,earth.r,tile.groundOrigin);
      earthDeformPoint.copy(earthDeformDir).multiplyScalar(rr).addScaledVector(tile.center,-tile.anchor).applyQuaternion(tile.qi);
      attr.setXYZ(k,earthDeformPoint.x,earthDeformPoint.y,earthDeformPoint.z);
      terrainSurface.normal(earthDeformDir,rr,earthDeformNormal).applyQuaternion(tile.qi);
      normalAttr.setXYZ(k,earthDeformNormal.x,earthDeformNormal.y,earthDeformNormal.z);
      const melt=sampleEarthMeltLocal(earthDeformDir);meltStrengthAttr.setX(k,melt.strength);meltBirthAttr.setX(k,melt.birth);
    }
    attr.needsUpdate=true;normalAttr.needsUpdate=true;groundAttr.needsUpdate=true;meltStrengthAttr.needsUpdate=true;meltBirthAttr.needsUpdate=true;
    tile.mesh.geometry.computeBoundingSphere();terrainSurface.stitch(tile,tile.stitchSteps||[1,1,1,1],true);
  }

  function refreshEarthTerrainDeformation(cr){
    for(const tile of earthSurfaceTiles.tiles.values())refreshEarthTileDeformation(tile,cr);
  }
  function stitchEarthSurfaceTiles(){
    const selected=new Map();
    for(const key of earthSurfaceTiles.committedKeys){const tile=earthSurfaceTiles.tiles.get(key);if(tile)selected.set(tile.ix+':'+tile.iy,tile);}
    earthSurfaceTiles.committedCells=selected;
    for(const tile of selected.values()){
      const S=tile.N-1,step=(x,y)=>{
        const other=selected.get(((x+tile.lonCells)%tile.lonCells)+':'+y);
        return other?Math.max(1,S/(other.N-1)):1;
      };
      terrainSurface.stitch(tile,[step(tile.ix-1,tile.iy),step(tile.ix+1,tile.iy),step(tile.ix,tile.iy-1),step(tile.ix,tile.iy+1)]);
    }
  }
  function earthLoadedSurfaceRadius(direction){
    const {committedCells,committedCenter,committedGrid}=earthSurfaceTiles;
    const cutoff=earthSurfaceCutaway.chordSq.value;
    if(!committedGrid||cutoff<0||direction.distanceToSquared(committedCenter)>cutoff)return null;
    const {lonCells,latCells}=committedGrid;
    const longitude=(Math.atan2(direction.z,-direction.x)+Math.PI*2)%(Math.PI*2);
    const x=longitude/(Math.PI*2)*lonCells;
    const y=Math.max(0,Math.min(latCells, (Math.asin(Math.max(-1,Math.min(1,direction.y)))+Math.PI*.5)/Math.PI*latCells));
    const ix=Math.min(lonCells-1,Math.floor(x)),iy=Math.min(latCells-1,Math.floor(y));
    if(!committedCells)return null;
    const tile=committedCells.get(ix+':'+iy);
    const contact=tile?terrainSurface.tileRadius(tile,x-ix,y-iy,direction):null;
    if(contact!==null)return contact;
    // A stitched triangle can cross the angular cell boundary. Check the
    // adjacent mesh before falling back to a different analytical height.
    for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){
      if(dx===0&&dy===0)continue;
      const row=iy+dy,column=(ix+dx+lonCells)%lonCells;
      const neighbour=committedCells.get(column+':'+row);
      if(!neighbour)continue;
      const hit=terrainSurface.tileRadius(neighbour,x-ix-dx,y-row,direction);
      if(hit!==null)return hit;
    }
    return null;
  }
  function updateEarthCutaway(altitude,fastFlightBlend){
    // Keep the detailed ring cached above the transition so it is ready
    // during descent. Shrink its visible footprint before handing off.
    const ordinaryCoverage=1-THREE.MathUtils.smoothstep(altitude,1550,3450);
    const lowFlightCoverage=1-THREE.MathUtils.smoothstep(altitude,850,1700);
    const coverage=THREE.MathUtils.lerp(ordinaryCoverage,lowFlightCoverage,fastFlightBlend);
    if(!earthSurfaceTiles.committedSignature||coverage<=0){
      earthSurfaceCutaway.chordSq.value=-1;
      return;
    }
    const {terrainChordSq}=earthSurfaceTiles;
    const scale=coverage*coverage;
    earthSurfaceCutaway.chordSq.value=terrainChordSq<0?-1:terrainChordSq*scale;
  }

  function updateEarthSurfaceTiles(flightSpeed=0,buildBudget=2.5,site=null){
    const warming=site&&!site.publish;
    earthSurfaceTiles.frame++;
    earthTileQ.copy(earth.mesh.quaternion).invert();earthTileN.copy(site?.position||pos).sub(earth.center);
    const seaAltitude=earthTileN.length()-earth.r;
    earthTileN.normalize().applyQuaternion(earthTileQ).normalize();
    // Use the analytical surface so the streaming height stays continuous
    // across shorelines and independent of which mesh is currently visible.
    const terrainReady=!earth.destroyed&&earthElevation.ready&&!earthHydrographyLoading&&!earthSurfaceMapsPending;
    let altitude=seaAltitude;
    if(terrainReady&&seaAltitude<worldMeters(9500)+5000){
      const coast=earthCoastDistance(earthTileN),inland=sampleEarthInlandWater(earthTileN);
      const waterLevel=earthWaterLevelLocal(earthTileN,coast,inland);
      if(waterLevel!==null)altitude-=waterLevel;
      else{
        const base=sampleEarthElevationRaster(earthTileN);
        altitude-=base+earthFineReliefLocal(earthTileN,base,coast,0,inland);
      }
    }
    const active=terrainReady&&altitude<5000;
    const fastFlightBlend=THREE.MathUtils.smoothstep(flightSpeed,430,630);
    const flightLod=!site&&(altitude>(earthSurfaceTiles.flightLod?30:55)||flightSpeed>430)&&
      flightSpeed>(earthSurfaceTiles.flightLod?75:110);
    if(!warming){
      earthSurfaceTiles.flightLod=flightLod;
      earthSurfaceCutaway.detail.value=active?1-THREE.MathUtils.smoothstep(altitude,1150,3000):0;
    }
    if(!active){
      if(site)return false;
      if(earthSurfaceTiles.pendingSignature){
        for(const key of earthSurfaceTiles.committedKeys){
          const tile=earthSurfaceTiles.tiles.get(key);
          if(tile){tile.group.visible=false;earthDetailRoot.remove(tile.group);}
        }
        earthSurfaceTiles.committedKeys.clear();earthSurfaceTiles.pendingKeys.clear();
        earthSurfaceTiles.committedCells?.clear();
        earthSurfaceTiles.pendingSignature=earthSurfaceTiles.committedSignature='';
        earthSurfaceTiles.pendingBuilds.length=0;earthSurfaceTiles.tileTask=null;
      }
      earthSurfaceCutaway.chordSq.value=-1;return;
    }
    // Pause refinement during fast overflight. Retain the complete ring so
    // small altitude or speed changes cannot blank it and start another build.
    if(fastFlightBlend>=1&&altitude>=1700){
      updateEarthCutaway(altitude,fastFlightBlend);
      return;
    }
    let lon=Math.atan2(earthTileN.z,-earthTileN.x);if(lon<0)lon+=Math.PI*2;const lat=Math.asin(Math.max(-1,Math.min(1,earthTileN.y)));
    // Group sixteen walking cells into one flight tile. The same physical
    // footprint can track a moving pilot with far fewer builds and draws.
    const cellScale=flightLod?4:1;
    const angular=cellScale*earthSurfaceTiles.tileSize/earth.r,lonCells=Math.ceil(Math.PI*2/angular),latCells=Math.ceil(Math.PI/angular),lonStep=Math.PI*2/lonCells,latStep=Math.PI/latCells;
    const gridX=lon/lonStep,gridY=(lat+Math.PI*.5)/latStep;
    let cx=Math.floor(gridX),cy=Math.max(0,Math.min(latCells-1,Math.floor(gridY)));
    if(!site&&earthSurfaceTiles.pendingSignature&&earthSurfaceTiles.planScale===cellScale){
      // Keep one terrain plan while the player skims a cell boundary.
      const dx=(gridX-earthSurfaceTiles.planX-.5+lonCells*1.5)%lonCells-lonCells*.5;
      const finishing=earthSurfaceTiles.pendingSignature!==earthSurfaceTiles.committedSignature;
      const margin=flightLod&&finishing?1.4:.53;
      if(Math.abs(dx)<margin)cx=earthSurfaceTiles.planX;
      if(Math.abs(gridY-earthSurfaceTiles.planY-.5)<margin)cy=earthSurfaceTiles.planY;
    }
    // Publish one complete footprint per destination, including on re-entry.
    const radius=Math.ceil(earthSurfaceTiles.activeRadius/cellScale);
    // Latitude/longitude cells narrow toward the poles. Expand the horizontal
    // ring there so the selected distance remains approximately circular.
    const lonRadius=Math.min(radius+4,Math.max(radius,Math.ceil(radius/Math.max(.35,Math.cos(lat)))));
    const mode=flightLod?':flight':'';
    const signature=cx+':'+cy+':'+radius+':'+lonRadius+mode;
    if(signature===earthSurfaceTiles.committedSignature){
      if(site){
        if(!warming)updateEarthCutaway(altitude,fastFlightBlend);
        return true;
      }
      // A completed ring and its planet-local clipping direction stay fixed
      // until the player crosses a cell or range boundary.
      if(earthSurfaceTiles.pendingSignature!==signature){
        earthSurfaceTiles.pendingSignature=signature;
        earthSurfaceTiles.planX=cx;earthSurfaceTiles.planY=cy;earthSurfaceTiles.planScale=cellScale;
        earthSurfaceTiles.pendingKeys=earthSurfaceTiles.committedKeys;
        earthSurfaceTiles.pendingCenter.copy(earthSurfaceTiles.committedCenter);
        earthSurfaceTiles.pendingBuilds.length=0;earthSurfaceTiles.tileTask=null;
      }
      updateEarthCutaway(altitude,fastFlightBlend);
      return;
    }
    if(signature!==earthSurfaceTiles.pendingSignature){
      const wanted=new Set(),missing=[],requested=new Map();
      for(let dy=-radius;dy<=radius;dy++)for(let dx=-lonRadius;dx<=lonRadius;dx++){
        const ix=((cx+dx)%lonCells+lonCells)%lonCells,iy=Math.max(0,Math.min(latCells-1,cy+dy)),d=dx*dx+dy*dy;
        const ring=d<=(fullScaleTerrain?1:2)?0:(d<=12?1:(d<=36?2:3));
        let lod=fullScaleTerrain&&d>0?ring+1:ring;
        if(flightLod)lod=d<=2?3:4;
        if(d>49)lod=fullScaleTerrain?5:4;
        const cell=ix+':'+iy,old=requested.get(cell);
        if(!old||d<old.d)requested.set(cell,{ix,iy,lod,d});
      }
      // Polar rows can request a cell more than once. Keep its finest LOD.
      for(const request of requested.values()){
        const key=(flightLod?'flight:':'')+request.ix+':'+request.iy+':'+request.lod;
        request.key=key;
        wanted.add(key);
        if(!earthSurfaceTiles.tiles.has(key))missing.push(request);
      }
      missing.sort((a,b)=>a.d-b.d||a.lod-b.lod);
      // Continue an in-progress tile if the next footprint also needs it.
      const currentKey=earthSurfaceTiles.pendingBuilds?.[earthSurfaceTiles.nextBuild]?.key;
      const resume=earthSurfaceTiles.tileTask&&missing.findIndex(item=>item.key===currentKey);
      if(Number.isInteger(resume)&&resume>=0)missing.unshift(missing.splice(resume,1)[0]);
      else earthSurfaceTiles.tileTask=null;
      earthSurfaceTiles.pendingSignature=signature;
      earthSurfaceTiles.planX=cx;earthSurfaceTiles.planY=cy;earthSurfaceTiles.planScale=cellScale;
      earthSurfaceTiles.pendingKeys=wanted;
      earthSurfaceTiles.pendingBuilds=missing;
      earthSurfaceTiles.nextBuild=0;
      const centerLon=(cx+.5)*lonStep,centerLat=-Math.PI*.5+(cy+.5)*latStep;
      const cosLat=Math.cos(centerLat);
      earthSurfaceTiles.pendingCenter.set(-Math.cos(centerLon)*cosLat,Math.sin(centerLat),Math.sin(centerLon)*cosLat);
    }
    // Build outward from the player under a small per-frame budget. Ultra can
    // cover far more land without turning a single frame into a long pause.
    const {pendingBuilds,pendingKeys}=earthSurfaceTiles;
    const buildStart=performance.now(),buildLimit=flightLod?12:6;
    for(let i=0;i<buildLimit&&earthSurfaceTiles.nextBuild<pendingBuilds.length;i++){
      const m=pendingBuilds[earthSurfaceTiles.nextBuild];
      const task=earthSurfaceTiles.tileTask||(earthSurfaceTiles.tileTask=createEarthSurfaceTile(m.ix,m.iy,lonCells,latCells,m.lod,m.key));
      let row;
      do{row=task.next();}while(!row.done&&performance.now()-buildStart<buildBudget);
      if(!row.done)break;
      row.value.group.visible=false;
      earthSurfaceTiles.tileTask=null;
      earthSurfaceTiles.nextBuild++;
      if(performance.now()-buildStart>=buildBudget)break;
    }
    // Keep the committed ring intact until all replacement tiles are ready.
    const committed=earthSurfaceTiles.nextBuild===pendingBuilds.length;
    if(committed&&!warming){
      for(const key of earthSurfaceTiles.committedKeys){
        if(pendingKeys.has(key))continue;
        const old=earthSurfaceTiles.tiles.get(key);
        if(old){old.group.visible=false;earthDetailRoot.remove(old.group);}
      }
      earthSurfaceTiles.committedKeys=new Set(pendingKeys);
      earthSurfaceTiles.committedSignature=signature;
      earthSurfaceTiles.committedGrid={lonCells,latCells,radius};
      stitchEarthSurfaceTiles();
      earthSurfaceTiles.committedCenter.copy(earthSurfaceTiles.pendingCenter);
      for(const key of earthSurfaceTiles.committedKeys){
        const tile=earthSurfaceTiles.tiles.get(key);
        if(!tile)continue;
        if(tile.group.parent!==earthDetailRoot)earthDetailRoot.add(tile.group);
        tile.group.visible=true;
        tile.lastUsed=earthSurfaceTiles.frame;
      }
      earthSurfaceCutaway.center.value.copy(earthSurfaceTiles.committedCenter);
      const south=-Math.PI*.5+Math.max(0,cy-radius)*latStep;
      const north=-Math.PI*.5+Math.min(latCells,cy+radius+1)*latStep;
      const latitude=-Math.PI*.5+(cy+.5)*latStep,longitudeSpan=(lonRadius+.5)*lonStep;
      earthSurfaceTiles.terrainChordSq=window.GodmanTerrainSurface.coveredCapChordSq(
        latitude,longitudeSpan,south,north,angular*.20
      );
    }
    if(!warming)updateEarthCutaway(altitude,fastFlightBlend);
    const cacheMargin=Math.max(24,earthSurfaceTiles.activeRadius*8),cacheLimit=pendingKeys.size+cacheMargin;
    if(earthSurfaceTiles.tiles.size>cacheLimit){
      const protectedKeys=new Set([...earthSurfaceTiles.committedKeys,...earthSurfaceTiles.pendingKeys]);
      const old=[...earthSurfaceTiles.tiles.values()].filter(t=>!protectedKeys.has(t.key)&&!t.group.visible).sort((a,b)=>a.lastUsed-b.lastUsed);
      const cacheTarget=pendingKeys.size+Math.floor(cacheMargin*.5);
      while(earthSurfaceTiles.tiles.size>cacheTarget&&old.length){const tile=old.shift();earthDetailRoot.remove(tile.group);tile.group.traverse(o=>{if(o.geometry)o.geometry.dispose();});earthSurfaceTiles.tiles.delete(tile.key);}
    }
    return committed;
  }

  function horizDir() {
    tmpQ.setFromAxisAngle(smoothUp, -yaw);
    return tmpV.copy(fwdRef).applyQuaternion(tmpQ).normalize();
  }

  function doJump() {
    const launchRadius=pos.distanceTo(groundPlanet.center);
    const launchGravity=groundPlanet.g*(groundPlanet.r/launchRadius)**2;
    const aim=camera.getWorldDirection(frameScratch.flightAim);
    if(!flightDynamics.beginLaunch(charge,aim,up,launchGravity,launchRadius,fuel))return;
    launchPressurePlanet=groundPlanet;
    launchPressureLocal.copy(pos).addScaledVector(up,-PLAYER_FEET+.03).sub(groundPlanet.center);
    launchPressureLocal.applyQuaternion(repulsorFrame.copy(groundPlanet.mesh.quaternion).invert());
    vel.set(0,0,0);
    groundMotion.set(0,0,0);flightThrottle=0;flightBrake=0;
    // Remain planted while the arms strike down. The ignition marker releases contact.
    jumpGrace = flightDynamics.launchDuration+.2;
    takeoffBlend = 1;
    airborneTime = 0;
  }

  // M: the fastest speed HUMANS have ever travelled — Apollo 10's re-entry
  // record of 39,937.7 km/h (11,094 m/s).
  function boostParker() {
    const dir = new THREE.Vector3();
    if (!grounded && vel.lengthSq() > 25) {
      dir.copy(vel).normalize(); // already moving: keep the heading, change ONLY the speed
    } else {
      dir.copy(camDir);
      if (grounded) {
        const rc = dir.dot(up);
        if (rc < 0.4) dir.addScaledVector(up, 0.4 - rc).normalize(); // climb out properly
        grounded = false;
        jumpGrace = 0.5;
      }
    }
    vel.copy(dir).multiplyScalar(worldMeters(11094));
    fuel = Math.max(0, fuel - 10);
  }

  function segHitsSphere(a, b, c, R) {
    const ab = tmpV3.copy(b).sub(a);
    const len2 = ab.lengthSq();
    if (len2 < 1e-9) return false;
    let t = tmpV.copy(c).sub(a).dot(ab) / len2;
    t = Math.max(0, Math.min(1, t));
    const closest = tmpV.copy(a).addScaledVector(ab, t);
    return closest.distanceTo(c) < R;
  }

  function findSurfaceContact(p,a,b,out){
    // Binary-search the actual displaced surface along the travelled segment.
    // This removes the old early-landing snap and remains reliable at high speed.
    const distance=a.distanceTo(b);
    const iterations=Math.max(1,Math.min(24,Math.ceil(Math.log2(distance/.01))));
    let lo=0,hi=1;
    for(let i=0;i<iterations;i++){
      const t=(lo+hi)*.5;
      out.copy(a).lerp(b,t);
      const n=tmpV3.copy(out).sub(p.center),r=n.length();
      if(r<1e-7){hi=t;continue;}
      n.divideScalar(r);
      const sr=surfaceR(p,n);
      if(sr>=0&&r<=sr+PLAYER_FEET)hi=t;else lo=t;
    }
    return out.copy(a).lerp(b,hi);
  }

  // true ground height including crater deformation. Interpolated on the SAME
  // vertex grid as the rendered mesh, so the physics floor IS the visible floor.
  const srV = new THREE.Vector3(), srQ = new THREE.Quaternion();
  function surfaceR(p, nWorld) {
    if (p === earth) {
      let base=earthSurfaceRadiusWorld(nWorld,false);
      if (!p.craters || p.craters.length===0) return base;
      srQ.copy(p.mesh.quaternion).invert();srV.copy(nWorld).applyQuaternion(srQ);
      let disp=0;
      for(const cr of p.craters){
        const distance=srV.distanceTo(cr.n)*p.r;
        if(cr.pierced&&distance<cr.R*.55)return -1;
        disp+=craterDisp(cr,distance);
      }
      return Math.max(p.r*.002,base+disp)+.18;
    }
    if(p.emissive)return p.r;
    srQ.copy(p.mesh.quaternion).invert();
    srV.copy(nWorld).applyQuaternion(srQ);
    if(cloudWorld(p))return p.r-Math.min(worldMeters(650),p.r*.005);
    return planetGround.contact(p,srV)??geology.radius(p,srV,worldMeters(1),craterDisp);
  }

  let toastTimer = null;
  function toast(text) {
    const el = document.getElementById('toast');
    el.textContent = text;
    el.style.opacity = 1;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.opacity = 0; }, 2200);
  }

  function enterBlackhole() {
    // A classical event horizon is one-way. The old mirrored-universe
    // teleport was a visual fantasy, not a result of general relativity.
    // Treat horizon crossing as loss of the mission and restore the player at
    // the home body, just like every other unrecoverable encounter.
    renderer.domElement.style.filter = '';
    toast('EVENT HORIZON CROSSED · NO OUTWARD TRAJECTORY');
    spawnOn(homePlanet());
  }

  function landOn(p,contactPoint) {
    if (p.blackhole) { enterBlackhole(); return; }
    if(cloudWorld(p)){
      // The deck is traversable. Below it the suit arrests the descent and
      // returns the pilot to local flight with enough thrust to clear the clouds.
      if(contactPoint)pos.copy(contactPoint);
      const radial=up.copy(pos).sub(p.center).normalize();
      if(airCarry!==p)vel.sub(frameVel(p,pos,tmpV));
      airCarry=p;grounded=false;
      vel.addScaledVector(radial,-vel.dot(radial));
      vel.addScaledVector(radial,Math.sqrt(2*p.g*(worldMeters(1100)+10)));
      pos.copy(p.center).addScaledVector(radial,surfaceR(p,radial)+PLAYER_FEET+1);
      prevPos.copy(pos);
      toast(p.name+' · pressure limit · emergency ascent');
      return;
    }
    if (p.deadly) {
      spawnOn(homePlanet());
      return;
    }
    if(contactPoint)pos.copy(contactPoint);
    groundPlanet = p;
    const n = tmpV.copy(pos).sub(p.center).normalize();
    const relativeLandingVel=tmpV2.copy(vel);
    if(p!==airCarry){
      if(airCarry)relativeLandingVel.add(frameVel(airCarry,pos,frameScratch.flightFrameVelocity));
      relativeLandingVel.sub(frameVel(p,pos,frameScratch.flightFrameVelocity));
    }
    const impactSpeed = Math.max(0, -relativeLandingVel.dot(n));
    earthInWater=p===earth&&earthWaterAtWorld(n);
    // Legs absorb ordinary landings over a short compression interval. Impact
    // animation begins gently below 2 m/s and reaches full depth around the
    // upper edge of survivable feet-first landing speed.
    landingImpact = earthInWater
      ? Math.max(.05,Math.min(.34,impactSpeed/12))
      : THREE.MathUtils.clamp((impactSpeed-1.4)/7.2,.08,1);
    landingStrength=landingImpact;landingAge=0;
    landingPose.from.copy(characterMotion?characterMotion.attitude:player.quaternion);
    landingPose.travel.copy(relativeLandingVel).addScaledVector(n,-relativeLandingVel.dot(n));
    const tangentVelocity=landingSlide.copy(relativeLandingVel).addScaledVector(n,-relativeLandingVel.dot(n));
    landingPose.roll=!!characterMotion&&!earthInWater&&!flightDynamics.hovering&&tangentVelocity.lengthSq()>12.25&&
      Math.abs(frameScratch.playerForward.set(0,1,0).applyQuaternion(landingPose.from).dot(n))<.63;
    if(landingPose.roll)lastFacing.copy(tangentVelocity).normalize();
    if(tangentVelocity.length()>18)tangentVelocity.setLength(18);
    groundMotion.copy(tangentVelocity);
    if(groundMotion.length()>RUN_SPEED)groundMotion.setLength(RUN_SPEED);
    if(!landingPose.roll)landingSlide.sub(groundMotion);
    if(p!==earth)landingSlide.clampLength(0,landingPose.roll?7:3);
    vel.set(0, 0, 0);
    groundMotion.set(0,0,0);flightThrottle=0;flightBrake=0;flightDynamics.reset();
    if(!contactPoint){
      const srL = surfaceR(p, n);
      pos.copy(p.center).addScaledVector(n, (srL < 0 ? p.r : srL) + PLAYER_FEET);
    }
    grounded = true;
    up.copy(n);
    if (target === p) { target = null; document.getElementById('targetBanner').style.display = 'none'; }
    if (!visited.has(p.name)) {
      visited.add(p.name);
      saveVisited();
    }
  }

  function toggleTarget() {
    const banner = document.getElementById('targetBanner');
    if (target) { target = null; banner.style.display = 'none'; return; }
    let best = null, bestAng = 0.45;
    for (const p of planets) {
      if (p.destroyed||grounded&&p===groundPlanet)continue;
      const dir = tmpV.copy(p.center).sub(pos).normalize();
      const ang = Math.acos(Math.max(-1, Math.min(1, dir.dot(camDir))));
      if (ang < bestAng) { bestAng = ang; best = p; }
    }
    if (best) {
      target = best;
      banner.style.display = 'block';
      toast('Locked: ' + best.name);
    } else {
      toast('No planet in the crosshair');
    }
  }

  // ---------- Overview camera (C) ----------
  function toggleOverview() {
    overview = !overview;
    if (overview) {
      oyaw = yaw; opitch = Math.max(.30,pitch);
      let dBest = Infinity, rr = earth.r;
      for (const p of planets) {
        const ds = pos.distanceTo(p.center) - p.r;
        if (ds < dBest) { dBest = ds; rr = p.r; }
      }
      overviewDist = Math.max(4,camera.position.length());
      overviewZoomTarget = Math.max((dBest + rr) * 3, rr * 12);
    }
    document.getElementById('crosshair').style.display = overview ? 'none' : 'block';
    document.getElementById('youAreHere').style.display = overview && !universeAnnotationsHidden ? 'block' : 'none';
  }
  // ---------- Asteroid strikes ----------
  function raySphere(o, d, c, R) {
    const oc = tmpV.copy(o).sub(c);
    const b = oc.dot(d);
    const disc = b * b - (oc.lengthSq() - R * R);
    if (disc < 0) return -1;
    const s = Math.sqrt(disc);
    const t1 = -b - s;
    if (t1 > 0) return t1;
    const t2 = -b + s;
    return t2 > 0 ? t2 : -1;
  }
  function fireAsteroid() {
    if (elapsed - lastFire < 0.25) return;
    let tgt = target, hitT = -1;
    if (!tgt) {
      let bestAng = 0.3;
      for (const p of planets) {
        const t = raySphere(pos, camDir, p.center, p.r);
        if (t > 0) { tgt = p; hitT = t; break; }
        const dir = tmpV2.copy(p.center).sub(pos).normalize();
        const ang = Math.acos(Math.max(-1, Math.min(1, dir.dot(camDir))));
        if (ang < bestAng) { bestAng = ang; tgt = p; }
      }
    }
    if (!tgt) { return; }
    lastFire = elapsed;
    let impactN;
    const t = hitT > 0 ? hitT : raySphere(pos, camDir, tgt.center, tgt.r);
    if (t > 0) {
      impactN = tmpV.copy(pos).addScaledVector(camDir, t).sub(tgt.center).normalize().clone();
    } else {
      const tc = Math.max(0, tmpV2.copy(tgt.center).sub(pos).dot(camDir));
      impactN = tmpV.copy(pos).addScaledVector(camDir, tc).sub(tgt.center).normalize().clone();
    }
    const impactW = tgt.center.clone().addScaledVector(impactN, tgt.r);
    const size = Math.max(2, Math.min(tgt.r * 0.002, 800));
    const tang = new THREE.Vector3().crossVectors(impactN, V3(0.3, 1, 0.2).normalize()).normalize();
    const startW = impactW.clone().addScaledVector(impactN, tgt.r * 1.6)
      .addScaledVector(tang, tgt.r * 0.04 * (Math.random() - 0.5));
    const flightT = 2.2;
    const velA = impactW.clone().sub(startW).divideScalar(flightT);
    const mesh = new THREE.Mesh(
      new THREE.DodecahedronGeometry(size, 1),
      new THREE.MeshPhongMaterial({ color: 0x6e5a48, emissive: 0x1a0d04, shininess: 8 })
    );
    const fire = new THREE.Sprite(new THREE.SpriteMaterial({
      map: softSprite('rgba(255,180,80,0.9)', 'rgba(255,90,20,0.4)'),
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending
    }));
    fire.scale.set(size * 5, size * 5, 1);
    mesh.add(fire);
    scene.add(mesh);
    asteroids.push({ mesh: mesh, w: startW, vel: velA, tgt: tgt, size: size,
      n: impactN.clone(),
      nL: impactN.clone().applyQuaternion(tgt.mesh.quaternion.clone().invert()),
      tLeft: flightT });
    sfxWhoosh(flightT);
  }

  function deformCrater(p, nWorld, size, laser=false) {
    if (p.isStar || p.destroyed || cloudWorld(p)) return null;
    const invQ = p.mesh.quaternion.clone().invert();
    const nLocal = nWorld.clone().applyQuaternion(invQ);
    if (!p.craters) p.craters = [];
    let cr = null;
    if(laser){
      // A high-energy beam ablates a broad surface basin. It melts and ejects
      // crust, but it does not magically remove an entire planetary core in a
      // few seconds; the resulting floor remains solid and landable.
      let nearest=Infinity;
      for(const c of p.craters){
        if(!c.laser)continue;
        const d=c.n.distanceTo(nLocal)*p.r,tolerance=Math.max(c.R*1.8,p.r*.12);
        if(d<tolerance&&d<nearest){nearest=d;cr=c;}
      }
      if(!cr){
        const initialR=Math.max(120,Math.min(p.r*.032,28000));
        cr={n:nLocal.clone(),R:initialR,depth:initialR*.1,laser:true,lastHeat:elapsed};
        p.craters.push(cr);
      }
      cr.R=Math.min(Math.max(320,p.r*.045),cr.R+Math.max(24,p.r*.0025));
      cr.depth=Math.min(cr.R*.24,cr.depth+Math.max(12,p.r*.0008));
      cr.n.lerp(nLocal,.08).normalize();cr.lastHeat=elapsed;
    } else {
      // Realistic asteroid impact: a wide, shallow bowl.
      for (const c of p.craters) {
        if (!c.laser&&c.n.distanceTo(nLocal) * p.r < c.R * 0.9) { cr = c; break; }
      }
      if (cr) {
        cr.R = Math.min(p.r * 0.5, cr.R * 1.06);
        cr.depth = Math.min(cr.R * 0.2, cr.depth * 1.05);
      } else {
        const baseR = Math.min(p.r * 0.42, Math.max(p.r * 0.09, (size || 10) * 90));
        cr = { n: nLocal.clone(), R: baseR, depth: baseR * 0.18 };
        p.craters.push(cr);
      }
    }
    // Earth's walking-scale tiles have much more detail than its orbital mesh;
    // update those vertices in place so deformation is immediate and stable.
    if(p===earth){
      refreshEarthTerrainDeformation(cr);
      for(const patch of earthMountainPatches){
        if(patch.centerLocal.distanceTo(cr.n)*earth.r<cr.R+22000)patch.mesh.visible=false;
      }
    }
    p.terrainRevision=(p.terrainRevision||0)+1;
    reapplyCraters(p,cr);
    return cr;
  }
  // real impact-crater profile (bowl + raised rim), shared by visuals AND physics
  function craterDisp(cr, d) {
    const tt = d / cr.R;
    if(cr.laser){
      if(tt<=.3){const q=tt/.3;return-cr.depth*(1-.07*q*q);}
      if(tt<=1){const q=(tt-.3)/.7,s=q*q*(3-2*q);return-cr.depth*(.93*(1-s))+.035*cr.depth*Math.sin(q*Math.PI)*Math.sin(q*Math.PI);}
      if(tt<1.18){const q=(tt-1)/.18,c=Math.cos(q*Math.PI/2);return.045*cr.depth*c*c;}
      return 0;
    }
    if (tt <= 1) {
      const c = Math.cos(tt * Math.PI / 2);
      return -cr.depth * c * c + 0.18 * cr.depth * Math.sin(tt * Math.PI) * Math.sin(tt * Math.PI);
    } else if (tt < 1.3) {
      const e2 = (tt - 1) / 0.3;
      const c = Math.cos(e2 * Math.PI / 2);
      return 0.15 * cr.depth * c * c;
    }
    return 0;
  }
  const earthCraterVertexDirection=new THREE.Vector3();
  function prepareEarthCraterVertices(p,cr,base){
    const neededRadius=cr.laser?p.r*.058:Math.min(p.r*.68,Math.max(cr.R*1.4,p.r*.14));
    if(cr._earthVertexIndices&&cr._earthVertexRadius>=neededRadius)return;
    const maxChord=neededRadius/p.r,indices=[];
    for(let i=0;i<base.length;i+=3){
      const x=base[i],y=base[i+1],z=base[i+2],inv=1/Math.sqrt(x*x+y*y+z*z);
      const dx=x*inv-cr.n.x,dy=y*inv-cr.n.y,dz=z*inv-cr.n.z;
      if(dx*dx+dy*dy+dz*dz<=maxChord*maxChord)indices.push(i/3);
    }
    cr._earthVertexIndices=new Uint32Array(indices);cr._earthVertexRadius=neededRadius;
  }
  function reapplyCraters(p,focusCrater=null) {
    // Recalculate absolute radii in place. Normalizing the current vertex first
    // prevents cumulative distortion, while avoiding a new 28k-vertex geometry
    // allocation on every laser tick.
    const geo = p===earth&&earthGlobe.detail?earthGlobe.detail:p.mesh.geometry;
    const attr = geo.attributes.position;
    const v = new THREE.Vector3();
    const base=p._baseTerrainPositions||(p._baseTerrainPositions=new Float32Array(attr.array));
    let indices=null,minIndex=0,maxIndex=attr.count-1;
    if(p===earth&&focusCrater){
      prepareEarthCraterVertices(p,focusCrater,base);indices=focusCrater._earthVertexIndices;
      if(indices.length){minIndex=indices[0];maxIndex=indices[indices.length-1];}
    }
    const count=indices?indices.length:attr.count;
    for (let k = 0; k < count; k++) {
      const i=indices?indices[k]:k,offset=i*3;
      v.fromArray(base,offset).multiply(p.mesh.scale);
      const baseRadius=v.length(),vu=v.divideScalar(baseRadius);
      let disp = 0;
      for (const cr of p.craters) disp += craterDisp(cr, vu.distanceTo(cr.n) * p.r);
      const nl=p===earth?baseRadius+Math.max(disp,-p.r*.998):Math.max(p.r*.002,baseRadius+disp);
      vu.multiplyScalar(nl).divide(p.mesh.scale);
      attr.setXYZ(i,vu.x,vu.y,vu.z);
    }
    if(indices&&indices.length){attr.updateRange.offset=minIndex*3;attr.updateRange.count=(maxIndex-minIndex+1)*3;}
    else{attr.updateRange.offset=0;attr.updateRange.count=-1;}
    attr.needsUpdate=true;
    if(p===earth){p._craterNormalsDirty=true;attr.setUsage(THREE.DynamicDrawUsage);}
    else{geo.computeVertexNormals();geo.computeBoundingSphere();}
    p.mesh.material.side = THREE.DoubleSide; // never see space through the ground
    p.mesh.material.needsUpdate = true;
  }
  let earthCraterNormalJob=false;
  function finishEarthCraterNormals(){
    if(!earth._craterNormalsDirty||earthCraterNormalJob)return;
    earthCraterNormalJob=true;
    const finish=()=>{
      earthCraterNormalJob=false;
      if(laserFiring){finishEarthCraterNormals();return;}
      const geo=earthGlobe.detail||earth.mesh.geometry;
      geo.computeVertexNormals();
      geo.attributes.normal.needsUpdate=true;
      earth._craterNormalsDirty=false;
    };
    if(typeof requestIdleCallback==='function')requestIdleCallback(finish,{timeout:500});else setTimeout(finish,30);
  }

  function scorchTexture(p, nLocal, craterR) {
    try {
      let img=p.tex.image;
      if(!img?.getContext)return;
      const w=img.width,h=img.height;
      // Archive and generated worlds share base maps. An impact paints only
      // its own world, even if another planet uses the same orbital texture.
      if(p.exoplanet&&!p.privateSurface){
        const canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
        canvas.getContext('2d').drawImage(img,0,0);
        const texture=p.tex.clone();texture.image=canvas;texture.needsUpdate=true;
        if(p.mesh.material.bumpMap===p.tex)p.mesh.material.bumpMap=texture;
        p.tex=texture;p.mesh.material.map=texture;p.privateSurface=true;img=canvas;
      }
      if(p.exoplanet&&planetGround.body===p)planetGround.image=null;
      const x = img.getContext('2d');
      const theta = Math.acos(Math.max(-1, Math.min(1, nLocal.y)));
      let phi = Math.atan2(nLocal.z, -nLocal.x);
      if (phi < 0) phi += Math.PI * 2;
      const px = phi / (Math.PI * 2) * w;
      const py = theta / Math.PI * h;
      const pr = Math.max(5, craterR / p.r / Math.PI * h * 1.3);
      function paint(cx) {
        const g = x.createRadialGradient(cx, py, pr * 0.1, cx, py, pr);
        g.addColorStop(0, 'rgba(10,6,4,0.96)');
        g.addColorStop(0.55, 'rgba(22,12,8,0.9)');
        g.addColorStop(0.8, 'rgba(40,20,10,0.55)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        x.fillStyle = g;
        x.beginPath(); x.arc(cx, py, pr, 0, Math.PI * 2); x.fill();
        // molten rim
        x.globalAlpha = 0.85;
        x.strokeStyle = '#ff7a22';
        x.lineWidth = Math.max(1.5, pr * 0.07);
        x.beginPath(); x.arc(cx, py, pr * 0.82, 0, Math.PI * 2); x.stroke();
        // lava cracks radiating from the centre
        for (let i = 0; i < 10; i++) {
          const a = Math.random() * Math.PI * 2;
          x.globalAlpha = 0.8;
          x.strokeStyle = Math.random() > 0.4 ? '#ff5a12' : '#ffb24a';
          x.lineWidth = 1 + Math.random() * 1.5;
          x.beginPath();
          let qx = cx + Math.cos(a) * pr * 0.1, qy = py + Math.sin(a) * pr * 0.1;
          x.moveTo(qx, qy);
          for (let s2 = 0; s2 < 4; s2++) {
            qx += Math.cos(a + (Math.random() - 0.5)) * pr * 0.2;
            qy += Math.sin(a + (Math.random() - 0.5)) * pr * 0.2;
            x.lineTo(qx, qy);
          }
          x.stroke();
        }
        // embers
        for (let i = 0; i < 26; i++) {
          x.globalAlpha = 0.5 + Math.random() * 0.5;
          x.fillStyle = Math.random() > 0.5 ? '#ff6a1a' : '#ffd24a';
          const ea = Math.random() * Math.PI * 2, er = pr * (0.2 + Math.random() * 0.75);
          x.fillRect(cx + Math.cos(ea) * er, py + Math.sin(ea) * er, 1.6, 1.6);
        }
        x.globalAlpha = 1;
      }
      paint(px);
      if (px - pr < 0) paint(px + w);
      if (px + pr > w) paint(px - w);
      p.tex.needsUpdate = true;
      // the wound GLOWS in the dark
      const m2 = p.mesh.material;
      if (!m2.emissiveMap || !m2.emissiveMap.image || !m2.emissiveMap.image.getContext) {
        const ec = document.createElement('canvas');
        ec.width = w; ec.height = h;
        const exi = ec.getContext('2d');
        exi.fillStyle = '#000'; exi.fillRect(0, 0, w, h);
        m2.emissiveMap = new THREE.CanvasTexture(ec);
        m2.emissiveMap.wrapS = THREE.RepeatWrapping;
        if (m2.emissive.getHex() === 0) m2.emissive.setHex(0xff8844);
        if (!m2.emissiveIntensity || m2.emissiveIntensity < 0.5) m2.emissiveIntensity = 0.85;
      }
      const ei = m2.emissiveMap.image;
      const ex2 = ei.getContext('2d');
      const sx = ei.width / w, sy = ei.height / h;
      const eg = ex2.createRadialGradient(px * sx, py * sy, pr * 0.05 * sx, px * sx, py * sy, pr * 0.9 * sx);
      eg.addColorStop(0, 'rgba(255,140,50,0.9)');
      eg.addColorStop(0.5, 'rgba(255,80,20,0.45)');
      eg.addColorStop(1, 'rgba(0,0,0,0)');
      ex2.fillStyle = eg;
      ex2.beginPath(); ex2.arc(px * sx, py * sy, pr * 0.95 * sx, 0, Math.PI * 2); ex2.fill();
      m2.emissiveMap.needsUpdate = true;
      m2.needsUpdate = true;
    } catch (e) {}
  }

  const debris = [];
  function homePlanet() {
    if (!earth.destroyed) return earth;
    for (const p of planets) if (!p.isStar && !p.destroyed && !cloudWorld(p)) return p;
    return planets[0];
  }
  function destroyPlanet(p) {
    if (p.destroyed) return;
    p.destroyed = true;
    for (let i = 0; i < 18; i++) {
      let dirD;
      do {
        dirD = new THREE.Vector3(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1);
      } while (dirD.lengthSq() > 1 || dirD.lengthSq() < 0.05);
      dirD.normalize();
      const m = new THREE.Mesh(
        new THREE.DodecahedronGeometry(p.r * (0.06 + Math.random() * 0.12), 0),
        new THREE.MeshPhongMaterial({ color: 0x6e5a48, emissive: 0x331505 })
      );
      scene.add(m);
      debris.push({
        mesh: m,
        w: p.center.clone().addScaledVector(dirD, p.r * (0.2 + Math.random() * 0.8)),
        vel: dirD.clone().multiplyScalar(p.r * (0.15 + Math.random() * 0.35)),
        spin: new THREE.Vector3(Math.random() * 2, Math.random() * 2, Math.random() * 2),
        age: 0
      });
    }
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({
      map: softSprite('rgba(255,245,210,1)', 'rgba(255,120,30,0.6)'),
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending
    }));
    spr.scale.setScalar(p.r);
    scene.add(spr);
    booms.push({ spr: spr, w: p.center.clone(), age: 0, dur: 3, base: p.r * 2 });
    boomW.copy(p.center); boomAge = 0; boomDur = 2.5;
    boomLight.distance = p.r * 40;
    const goners = new Set([p.mesh, p.atmoMesh, p.cloudMesh, p.ringMesh,
      p.labelEntry && p.labelEntry.spr].filter(Boolean));
    for (let i = renderObjs.length - 1; i >= 0; i--) {
      if (goners.has(renderObjs[i].o)) { scene.remove(renderObjs[i].o); renderObjs.splice(i, 1); }
    }
    for (let i = labels.length - 1; i >= 0; i--) if (labels[i].body === p) labels.splice(i, 1);
    const pi = planets.indexOf(p);
    if (pi >= 0) planets.splice(pi, 1);
    if (target === p) { target = null; document.getElementById('targetBanner').style.display = 'none'; }
    if (airCarry === p) airCarry = null;
    if (groundPlanet === p) { grounded = false; groundPlanet = homePlanet(); vel.set(0, 0, 0); jumpGrace = 1; }
    sfxBoom();
  }

  function explode(p, nWorld, size) {
    if (p.destroyed) { sfxBoom(); return; }
    const impactW = p.center.clone().addScaledVector(nWorld, p.r);
    const crRec = deformCrater(p, nWorld, size);
    if (crRec) {
      const nL = nWorld.clone().applyQuaternion(p.mesh.quaternion.clone().invert());
      scorchTexture(p, nL, crRec.R);
    }
    sfxBoom();
    const base = Math.max(p.r * 0.6, size * 24);
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({
      map: softSprite('rgba(255,240,200,1)', 'rgba(255,120,30,0.55)'),
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending
    }));
    spr.scale.set(base * 0.3, base * 0.3, 1);
    scene.add(spr);
    booms.push({ spr: spr, w: impactW, age: 0, dur: 1.6, base: base });
    boomW.copy(impactW); boomAge = 0; boomDur = 1.2;
    boomLight.distance = p.r * 2;
    if (p === groundPlanet && grounded) squash = 0.7;
  }

  // ---------- HUD ----------
  const hudPlanet = document.getElementById('hudPlanet');
  const hudAlt = document.getElementById('hudAlt');
  const hudSpeed = document.getElementById('hudSpeed');
  const hudGrav = document.getElementById('hudGrav');
  const chargeWrap = document.getElementById('chargeWrap');
  const chargeBar = document.getElementById('chargeBar');
  chargeBar.style.gridTemplateColumns='repeat('+jumpStages+', 1fr)';
  const chargeSegments=Array.from({length:jumpStages},()=>{const segment=document.createElement('span');chargeBar.appendChild(segment);return segment;});
  chargeWrap.setAttribute('aria-valuemax',String(jumpStages));
  const fuelBar = document.getElementById('fuelBar');
  const targetBanner = document.getElementById('targetBanner');

  function fmtDist(m) {
    const real = m * metersPerUnit;
    if (real < 1e4) return real.toFixed(0) + ' m';
    if (real < 1e8) return (real / 1e3).toFixed(1) + ' km';
    if (real < 0.5 * 9.461e15) return (real / 1.496e11).toFixed(3) + ' AU';
    return (real / 9.461e15).toFixed(2) + ' ly';
  }
  function fmtSpeed(v) {
    const real = v * metersPerUnit;
    if (real < 1e4) return real.toFixed(0) + ' m/s';
    if (real < 1e7) return (real / 1e3).toFixed(1) + ' km/s';
    return (real / 2.998e8).toFixed(2) + ' c';
  }
  function fmtLocalSpeed(v){
    if(v<10)return v.toFixed(1)+' m/s';
    if(v<1000)return v.toFixed(0)+' m/s';
    return (v/1000).toFixed(1)+' km/s';
  }

  const rebaseShift = new THREE.Vector3();
  const rebaseSeen = new Set();
  function rebaseUniverse() {
    if (pos.lengthSq() < 1) return;
    rebaseShift.copy(pos);
    rebaseSeen.clear();
    for (const ro of renderObjs) {
      if (!rebaseSeen.has(ro.w)) { ro.w.sub(rebaseShift); rebaseSeen.add(ro.w); }
    }
    for (const p of planets) p.prevCenter.sub(rebaseShift);
    for (const s of catalogStars) s.center.sub(rebaseShift);
    for (const a of asteroids) a.w.sub(rebaseShift);
    for (const b of booms) b.w.sub(rebaseShift);
    for (const dd of debris) dd.w.sub(rebaseShift);
    boomW.sub(rebaseShift);
    prevPos.sub(rebaseShift);
    pos.set(0, 0, 0);
  }

  spawnOn(homePlanet());
  // A texture's bump map is available immediately. Build the higher-quality
  // normal map only for a world that is close enough to show surface relief.
  let nextReliefCheck=0;
  function scheduleVisibleRelief(cameraWorld,time){
    if(!loaderHidden||pendingRelief||time<nextReliefCheck)return;
    nextReliefCheck=time+.25;
    let body=null,best=32;
    for(const p of planets){
      if(!p.reliefPending||p._realNormal||p===earth||p.destroyed)continue;
      const distance=cameraWorld.distanceTo(p.center)/p.r;
      if(distance<best){body=p;best=distance;}
    }
    if(!body)return;
    pendingRelief=body;
    const prepare=()=>{
      pendingRelief=null;
      prepareBodyRelief(body);
    };
    if(typeof requestIdleCallback==='function')requestIdleCallback(prepare,{timeout:1000});
    else setTimeout(prepare,0);
  }

  function prepareBodyRelief(body){
    if(body.destroyed||body._realNormal||!body.reliefPending)return;
    body.reliefPending=false;
    try{
      const material=body.mesh.material,texture=body.tex;
      let normal=reliefNormalCache.get(texture);
      if(!normal){
        normal=normalFromCanvas(texture.image,2.2);
        reliefNormalCache.set(texture,normal);
      }
      material.normalMap=normal;
      material.normalScale.set(.85,.85);
      material.bumpMap=null;
      material.needsUpdate=true;
    }catch(e){}
  }

  function scheduleSkyWarmup(work){
    if(typeof requestIdleCallback==='function')requestIdleCallback(work,{timeout:1200});
    else requestAnimationFrame(()=>setTimeout(work,0));
  }
  deepSkyRenderer.preparePanoramaTexture=(texture,useTexture)=>{
    const upload=()=>scheduleSkyWarmup(()=>{
      renderer.initTexture(texture);
      useTexture();
    });
    const decoding=texture.image?.decode?.();
    if(decoding)decoding.then(upload,upload);
    else upload();
  };
  let skyWarmupStarted=false,skyWarmupFinished=false,skyWarmupTotal=0,skyWarmupDone=0;
  function warmSpaceRendering(){
    if(skyWarmupStarted)return;
    skyWarmupStarted=true;
    deepSkyRenderer.preloadHomePanorama();
    const warmScene=new THREE.Scene();
    const warmTarget=new THREE.WebGLRenderTarget(4,4,{depthBuffer:false});
    warmTarget.texture.encoding=renderer.outputEncoding;
    const sky=deepSkyRenderer;
    const objects=[...new Set([sky.homeGalaxy.volume,cosmicBackdrop,...starLayers,
      ...sky.galaxies.map(g=>g.mesh),...sky.nebulae.map(n=>n.mesh),...sky.clusters.map(c=>c.mesh),
      ...sky.backdrops.map(b=>b.points),...sky.veils.map(v=>v.mesh)].filter(Boolean))];
    skyWarmupTotal=objects.length;
    let next=0;
    const prepare=()=>{
      const object=objects[next++].clone(false);
      const geometry=object.geometry,{start,count}=geometry.drawRange;
      geometry.setDrawRange(0,3);
      object.visible=true;
      object.frustumCulled=false;
      warmScene.add(object);
      const target=renderer.getRenderTarget();
      renderer.setRenderTarget(warmTarget);
      try{
        renderer.render(warmScene,camera);
      }finally{
        renderer.setRenderTarget(target);
        warmScene.remove(object);geometry.setDrawRange(start,count);skyWarmupDone=next;
        if(next<objects.length)scheduleSkyWarmup(prepare);
        else{warmTarget.dispose();skyWarmupFinished=true;}
      }
    };
    scheduleSkyWarmup(prepare);
  }

  const fixedWorlds=planets.filter(p=>p!==earth&&!p.emissive&&!p.isStar&&!streamedPlanets.includes(p));
  let preparedWorlds=0,worldJob=null;
  function prepareWorlds(){
    if(pendingPlanetTextures||preparedWorlds===fixedWorlds.length)return;
    const body=fixedWorlds[preparedWorlds];
    if(!worldJob){
      prepareBodyRelief(body);
      for(const texture of [body.tex,body.mesh.material.normalMap,body.mesh.material.emissiveMap,body.mesh.material.roughnessMap]){
        if(texture)renderer.initTexture(texture);
      }
      worldJob=planetGround.buildGlobe(body,body.mesh.geometry);
    }
    const deadline=performance.now()+7;
    let step;
    do{step=worldJob.next();}while(!step.done&&performance.now()<deadline);
    if(step.done){
      planetGround.preparedGlobes.set(body,step.value);
      preparedWorlds++;worldJob=null;
    }
  }

  let terrainBuffersReady=false;
  function warmTerrainBuffers(tiles){
    if(terrainBuffersReady)return true;
    // Submit every section, including the hemisphere behind the camera, and
    // the landing tiles in every direction before revealing the first frame.
    const warmScene=new THREE.Scene(),material=new THREE.MeshBasicMaterial();
    const target=new THREE.WebGLRenderTarget(1,1),previous=renderer.getRenderTarget();
    const ranges=new Map();
    function prepare(geometry){
      if(!geometry||ranges.has(geometry))return;
      ranges.set(geometry,{...geometry.drawRange});
      geometry.setDrawRange(0,3);
      const mesh=new THREE.Mesh(geometry,material);
      mesh.frustumCulled=false;warmScene.add(mesh);
    }
    for(const section of earthGlobe.sections)prepare(section.geometry);
    prepare(earthGlobe.orbit);
    for(const body of fixedWorlds){prepare(body.mesh.geometry);prepare(planetGround.preparedGlobes.get(body));}
    for(const key of tiles.committedKeys)tiles.tiles.get(key).group.traverse(o=>prepare(o.geometry));
    try{
      renderer.setRenderTarget(target);renderer.render(warmScene,camera);
      terrainBuffersReady=true;
    }finally{
      for(const [geometry,range] of ranges)geometry.setDrawRange(range.start,range.count);
      renderer.setRenderTarget(previous);target.dispose();material.dispose();
    }
    return terrainBuffersReady;
  }

  // ---------- Main loop ----------
  const clock = new THREE.Clock();
  let elapsed = 0, nextLoadingDraw=0, nextHudUpdate=0;
  function setHudText(element,text){
    if(element.textContent!==text)element.textContent=text;
  }
  // Opt-in timings for local performance checks; ordinary play has no samples.
  const profileEnabled=new URLSearchParams(location.search).has('profile');
  const profile={frames:0,frameMs:0,cpuMs:0,terrainMs:0,animationMs:0,renderMs:0};
  let profileStart=0,profileTerrain=0,profileAnimation=0,profileRender=0;
  let profileOutput=null;
  if(profileEnabled){
    profileOutput=document.createElement('pre');profileOutput.id='performanceStats';
    profileOutput.style.cssText='position:fixed;right:12px;bottom:12px;z-index:10000;background:#101820e8;color:#edf2f7;padding:12px;font:12px monospace;pointer-events:none';
    document.body.appendChild(profileOutput);
  }
  if(profileEnabled)window.gamePerformance=()=>({...profile,
    worldScale:'1:'+metersPerUnit,earthRadius:earth.r,earthOrbit:earth.orbit.R,moonOrbit:moon.orbit.R,
    drawCalls:renderer.info.render.calls,triangles:renderer.info.render.triangles,
    points:renderer.info.render.points,pixelRatio:renderer.getPixelRatio(),
    terrainTiles:earthSurfaceTiles.tiles.size,body:groundPlanet.name,
    grounded,verticalSpeed:vel.dot(smoothUp),throttle:flightThrottle,
    thrustDirection:activeThrustDirection.toArray(),
    surfaceAltitude:pos.distanceTo(groundPlanet.center)-groundPlanet.r,
    atmosphereTop:worldMeters((window.GodmanSkyProfile(groundPlanet)||{top:0}).top)});
  const adaptiveQuality=new window.GodmanAdaptiveQuality(renderer,CONFIG.renderer,()=>{
    if(composer)composer.setSize(innerWidth,innerHeight);
    if(stylePass)stylePass.uniforms.resolution.value.set(innerWidth,innerHeight);
  });
  applyGraphicsQuality(Number(document.getElementById('setQuality').value));
  let terrainFlashlightShadows=false;
  const frameScratch={
    prevUp:new THREE.Vector3(),h:new THREE.Vector3(),right:new THREE.Vector3(),move:new THREE.Vector3(),
    groundDesired:new THREE.Vector3(),relativeVel:new THREE.Vector3(),
    gravity:new THREE.Vector3(),flightFrameVelocity:new THREE.Vector3(),flightAim:new THREE.Vector3(),
    groundN:new THREE.Vector3(),targetCross:new THREE.Vector3(),lookTarget:new THREE.Vector3(),
    playerQ:new THREE.Quaternion(),playerForward:new THREE.Vector3(),playerCross:new THREE.Vector3(),
    yawQ:new THREE.Quaternion(),leanQ:new THREE.Quaternion(),overviewQ:new THREE.Quaternion(),overviewDir:new THREE.Vector3(),
    localUp:new THREE.Vector3(0,1,0),localForward:new THREE.Vector3(0,0,-1),localRight:new THREE.Vector3(1,0,0)
  };

  function animate() {
    if(earthLoadFailed)return;
    requestAnimationFrame(animate);
    const frameDt=clock.getDelta(),dt=Math.min(frameDt,0.05);
    if(!(dt>0))return;
    if(loaderHidden&&gamePaused()){
      if(earthEventsOpen)prepareEarthEventTerrain();
      if(redrawPausedScene){renderer.render(scene,camera);redrawPausedScene=false;}
      return;
    }
    if(profileEnabled)profileStart=performance.now();
    elapsed += dt;
    for(const material of stellarSurfaceMaterials)material.uniforms.time.value=elapsed;
    jumpGrace = Math.max(0, jumpGrace - dt);
    rebaseUniverse();
    updateStreamedMilkySystem(elapsed);

    // --- planetary motion: orbits + axial spin at real (compressed) rates ---
    const simdt = dt * TIME_SCALE;
    for (const p of planets) {
      const observationOrbit=p===moon?eventMoonOrbit:null;
      if(p.orbit){
        p.prevCenter.copy(p.center);
        p.orbit.ang+=p.orbit.w*simdt;
        if(observationOrbit){
          observationOrbit.offset.applyAxisAngle(observationOrbit.axis,observationOrbit.rate*simdt);
          p.center.copy(earth.center).add(observationOrbit.offset);
        }else{
          const {ang,inc,R,parent}=p.orbit;
          p.center.set(
            parent.center.x+R*Math.cos(ang),
            parent.center.y+R*Math.sin(ang)*Math.sin(inc),
            parent.center.z+R*Math.sin(ang)*Math.cos(inc));
          if(p===moon&&restoreMoonOrbit){
            const oldDirection=tmpV.copy(p.prevCenter).sub(earth.prevCenter).normalize();
            const newDirection=tmpV2.copy(p.center).sub(earth.center).normalize();
            p.mesh.quaternion.premultiply(tmpQ.setFromUnitVectors(oldDirection,newDirection));
            p.prevCenter.copy(p.center);
            restoreMoonOrbit=false;
          }
        }
        p.velNow.copy(p.center).sub(p.prevCenter).divideScalar(dt);
      }
      if(p.spinW){
        const axis=observationOrbit?observationOrbit.axis:p.spinAxis;
        const rate=observationOrbit?observationOrbit.rate:p.spinW;
        p.mesh.quaternion.premultiply(tmpQ.setFromAxisAngle(axis,rate*simdt));
      }
      // cull worlds that are smaller than a pixel (their glows/labels remain)
      const visCull = target===p || pos.distanceToSquared(p.center) < (p.r * 8000)**2;
      p.mesh.visible = visCull;
      if (p.atmoMesh) p.atmoMesh.visible = visCull;
      if (p.cloudMesh) p.cloudMesh.visible = visCull;
      if (p.ringMesh) p.ringMesh.visible = visCull;
      if (p.nightMesh) p.nightMesh.visible = visCull;
      if (p.atmoMat && visCull) {
        p.atmoMat.uniforms.sunDirection.value.copy(nearestStarTo(p.center).center).sub(p.center).normalize();
      }
    }
    // --- co-rotating frame: near a world you move WITH it (orbit + spin) ---
    if (grounded) {
      airCarry = groundPlanet;
    } else {
      let want = null, bd = Infinity;
      for (const p of planets) {
        if (p.isStar) continue;
        const ds = pos.distanceTo(p.center) - p.r;
        if (ds < bd) { bd = ds; want = (ds < p.r * 1.5) ? p : null; }
      }
      if (want !== airCarry) {
        if (airCarry) vel.add(frameVel(airCarry, pos, tmpV));  // leave frame: gain its velocity
        if (want) vel.sub(frameVel(want, pos, tmpV));          // enter frame: motion becomes relative
        airCarry = want;
      }
    }
    if (airCarry) {
      const gp = airCarry;
      if (gp.orbit) pos.add(tmpV.copy(gp.center).sub(gp.prevCenter));
      if (gp.spinW) {
        const orbit=gp===moon?eventMoonOrbit:null;
        const qs=tmpQ.setFromAxisAngle(orbit?.axis||gp.spinAxis,(orbit?.rate??gp.spinW)*simdt);
        if(grounded){groundMotion.applyQuaternion(qs);landingSlide.applyQuaternion(qs);}
        pos.sub(gp.center).applyQuaternion(qs).add(gp.center);
        vel.applyQuaternion(qs);
        up.applyQuaternion(qs);
        smoothUp.applyQuaternion(qs).normalize();
        fwdRef.applyQuaternion(qs);
        lastFacing.applyQuaternion(qs);
      }
      if (grounded) prevPos.copy(pos);
    }
    if(earth.cloudMesh)earth.cloudMesh.quaternion.copy(earth.mesh.quaternion);
    if (earth.nightMesh) {
      earth.nightMesh.quaternion.copy(earth.mesh.quaternion);
      earth.nightMat.uniforms.sunDirection.value.copy(sun.center).sub(earth.center).normalize();
    }
    earthWaterTime.value=elapsed;earthTerrainTime.value=elapsed;
    for (const bb of blackhole.diskBands) bb.mesh.rotateZ(bb.w * dt);

    // --- SOI gravity ---
    let domBody = null, domFrac = Infinity;
    for (const p of planets) {
      if (p.isStar) continue;
      const frac = pos.distanceTo(p.center) / p.soi;
      if (frac < 1 && frac < domFrac) { domFrac = frac; domBody = p; }
    }
    if (!domBody) {
      let bestG = -1;
      for (const s of stars) {
        const d = Math.max(pos.distanceTo(s.center), s.r * 0.6);
        const g = s.g * (s.r / d) * (s.r / d);
        if (g > bestG) { bestG = g; domBody = s; }
      }
    }
    const dDom = Math.max(pos.distanceTo(domBody.center), domBody.r * 0.6);
    const gDom = domBody.g * (domBody.r / dDom) * (domBody.r / dDom);
    const accel = frameScratch.gravity.copy(domBody.center).sub(pos).normalize().multiplyScalar(gDom);

    let distSurf = Infinity, nearestP = planets[0];
    for (const p of planets) {
      let pr = p.r;
      if (p.craters || (p!==earth&&!p.emissive&&pos.distanceToSquared(p.center)<(1.5*p.r)**2)) {
        pr = surfaceR(p, tmpV.copy(pos).sub(p.center).normalize());
        if (pr < 0) pr = p.r * 0.02;
      }
      const ds = pos.distanceTo(p.center) - pr;
      if (ds < distSurf) { distSurf = ds; nearestP = p; }
    }
    if (grounded) {
      up.copy(pos).sub(groundPlanet.center).normalize();
    } else if (distSurf < nearestP.r * 6) {
      // close to a world: align with its surface for landing
      up.copy(pos).sub(nearestP.center).normalize();
    } else {
      // deep-space cruise: hold a stable horizon — no flipping when
      // gravity fields hand over mid-flight
      up.copy(smoothUp);
    }
    const prevUp = frameScratch.prevUp.copy(smoothUp);
    smoothUp.lerp(up, 1 - Math.pow(grounded ? 0.002 : 0.03, dt)).normalize();
    tmpQ.setFromUnitVectors(prevUp, smoothUp);
    fwdRef.applyQuaternion(tmpQ);
    fwdRef.addScaledVector(smoothUp, -fwdRef.dot(smoothUp));
    if (fwdRef.lengthSq() < 1e-6) fwdRef.set(smoothUp.y, smoothUp.z, -smoothUp.x);
    fwdRef.normalize();

    if (target) {
      const dir = tmpV3.copy(target.center).sub(pos).normalize();
      const desiredPitch = Math.max(-1.45, Math.min(1.45,
        -Math.asin(Math.max(-1, Math.min(1, dir.dot(smoothUp))))));
      pitch = damp(pitch, desiredPitch, 3.2, dt);
      const dh = tmpV.copy(dir).addScaledVector(smoothUp, -dir.dot(smoothUp));
      if (dh.lengthSq() > 1e-9) {
        dh.normalize();
        const cr = frameScratch.targetCross.crossVectors(fwdRef, dh);
        const desiredYaw = -Math.atan2(cr.dot(smoothUp), fwdRef.dot(dh));
        yaw = dampAngle(yaw, desiredYaw, 3.2, dt);
      }
    }

    const h = frameScratch.h.copy(horizDir());
    const right = frameScratch.right.crossVectors(h, smoothUp).normalize();
    const mv = moveInput(h, right, frameScratch.move);

    navActive=false;
    if(charging&&grounded){
      const held=(performance.now()-chargeStartedAt)/1000;
      charge=Math.min(1,held/CHARGE_TIME);
      if(navTakeoff&&autoDepartureTarget()&&held>.42){
        charge=Math.max(charge,.38);
        doJump();
        charging=false;charge=0;navTakeoff=false;
      }
    }

    supercell.update(earth,pos,elapsed,stormGroundHeight,sun);
    if(earthEvent?.id==='tornado'&&elapsed-supercell.start>=215)clearEarthEvent();
    if(grounded&&charging)mv.set(0,0,0);
    if(grounded&&flightDynamics.launchQueued){
      mv.set(0,0,0);
      if(flightDynamics.prepareLaunch(dt)){grounded=false;vel.set(0,0,0);takeoffBlend=1;airborneTime=0;}
    }
    let thrusting = false;
    groundSpeedNow = 0;

    if (grounded) {
      fuel = Math.min(FUEL_MAX, fuel + FUEL_REFILL_GROUND * dt);
      const preN=tmpV3.copy(pos).sub(groundPlanet.center).normalize();
      earthInWater=groundPlanet===earth&&earthWaterAtWorld(preN);
      swimBlend=damp(swimBlend,earthInWater?1:0,earthInWater?4.5:7,dt);
      const speed = earthInWater
        ? 4.4*(keys.ShiftLeft||keys.ShiftRight?1.45:1)*(charging?.55:1)
        : (keys.ShiftLeft||keys.ShiftRight?RUN_SPEED:WALK_SPEED)*(charging?.35:1);
      const rolling=landingPose.roll&&landingAge<.77;
      const desiredGround=frameScratch.groundDesired.copy(mv).multiplyScalar(rolling?0:speed);
      if(groundPlanet===earth)desiredGround.addScaledVector(supercell.wind,.15);
      const changingDirection=groundMotion.lengthSq()>.01&&desiredGround.lengthSq()>.01&&groundMotion.dot(desiredGround)<0;
      const dryBraking=groundPlanet===earth?7.5:22;
      const response=desiredGround.lengthSq()>.01?(changingDirection?10.5:(earthInWater?2.8:5.8)):(earthInWater?3.6:dryBraking);
      groundMotion.lerp(desiredGround,1-Math.exp(-response*dt));
      groundMotion.addScaledVector(preN,-groundMotion.dot(preN));
      if(groundMotion.lengthSq()<.0004)groundMotion.set(0,0,0);
      groundSpeedNow=groundMotion.length();
      pos.addScaledVector(groundMotion,dt);
      if(landingSlide.lengthSq()>.001){
        landingSlide.addScaledVector(preN,-landingSlide.dot(preN));
        const slideSpeed=landingSlide.length();
        // Coulomb-style surface friction removes a fixed amount of speed per
        // second, unlike exponential damping which made every landing snap.
        const grip=groundPlanet===earth?.8:(rolling?14:22);
        const frictionAccel=Math.max(grip,groundPlanet.g*(rolling?1.35:earthInWater?1.3:.68));
        const nextSlideSpeed=Math.max(0,slideSpeed-frictionAccel*dt);
        if(slideSpeed>0){
          const slideTime=Math.min(dt,slideSpeed/frictionAccel);
          pos.addScaledVector(landingSlide,slideTime*(slideSpeed+nextSlideSpeed)/(2*slideSpeed));
        }
        if(nextSlideSpeed>0)landingSlide.multiplyScalar(nextSlideSpeed/slideSpeed);
        else landingSlide.set(0,0,0);
      }else landingSlide.set(0,0,0);
      const n = frameScratch.groundN.copy(pos).sub(groundPlanet.center).normalize();
      const srG = surfaceR(groundPlanet, n);
      if (srG < 0) {
        grounded = false; // the ground is gone — fall into the tunnel
        vel.copy(groundMotion);
        groundMotion.set(0,0,0);
      } else {
        const waterNow=groundPlanet===earth&&earthWaterAtWorld(n);
        earthInWater=waterNow;
        if(waterNow){
          const targetR=srG+PLAYER_FEET-.82+Math.sin(elapsed*1.8)*.045;
          const currentR=pos.distanceTo(groundPlanet.center);
          const buoyantR=currentR+(targetR-currentR)*(1-Math.exp(-4.8*dt));
          pos.copy(groundPlanet.center).addScaledVector(n,buoyantR);
        }else{
          pos.copy(groundPlanet.center).addScaledVector(n,srG+PLAYER_FEET);
        }
      }
      up.copy(n);
      prevPos.copy(pos);
      if (groundMotion.lengthSq() > .01) lastFacing.lerp(tmpV3.copy(groundMotion).normalize(), 1 - Math.exp(-12 * dt)).normalize();
    } else {
      earthInWater=false;
      swimBlend=damp(swimBlend,0,6,dt);
      const nearBlackhole=nearestP.blackhole&&pos.distanceTo(nearestP.center)<nearestP.r*20;
      const relativeVel=frameScratch.relativeVel;
      const frameVelocity=frameScratch.flightFrameVelocity.set(0,0,0);
      if(nearestP!==airCarry)frameVelocity.copy(nearestP.velNow);
      relativeVel.copy(vel).sub(frameVelocity);
      const currentFlightSpeed=relativeVel.length();
      const braking=keys.ShiftLeft||keys.ShiftRight;
      const wantsThrust=keys.Space&&!charging&&fuel>0&&!braking;
      // Derive aim from the current look input rather than last frame's camera.
      const aim=frameScratch.flightAim.copy(h).multiplyScalar(Math.cos(pitch)).addScaledVector(smoothUp,-Math.sin(pitch)).normalize();
      if(overview)aim.copy(camDir);
      // Start blending toward cruise within the deeper full-scale atmosphere.
      const surface=1-THREE.MathUtils.smoothstep(Math.max(0,distSurf),
        realScaleFlight?18000:5000,realScaleFlight?90000:20000);
      const guided=keys.Space&&!braking&&!overview&&navigableTarget(target)&&
        flightDynamics.launchAge>=flightDynamics.launchDelay+flightDynamics.launchDuration;
      if(guided){
        navActive=true;
        navOffset.copy(target.center).sub(pos);
        const distance=navOffset.length();
        navFrame.copy(target.velNow);
        if(target===airCarry)navFrame.set(0,0,0);
        else{
          if(!target.isStar&&distance<target.r*3){
            const spinBlend=1-THREE.MathUtils.smoothstep(distance/target.r,2.5,3);
            navFrame.lerp(frameVel(target,pos,navVelocity),spinBlend);
          }
          if(airCarry)navFrame.sub(frameVel(airCarry,pos,navVelocity));
        }
        const landing=!(target.deadly||target.isStar||target.blackhole||cloudWorld(target));
        let arrivalRadius=target.r*(target.blackhole?24:landing?1:3.4);
        if(landing){
          // Resolve the actual ground in the arrival corridor. At range use a
          // conservative radius so mountain peaks cannot surprise the brake.
          const margin=target===earth?worldMeters(12000):target.r*.015;
          const altitude=distance-target.r;
          if(altitude<Math.max(margin*4,12000)){
            const ground=surfaceR(target,navRadial.copy(navOffset).normalize().negate());
            if(ground>0)arrivalRadius=ground;
          }else arrivalRadius+=margin;
          arrivalRadius+=PLAYER_FEET;
        }
        let departure=null;
        if(nearestP!==target&&distSurf<Math.max(2000,nearestP.r*.75)){
          navRadial.copy(pos).sub(nearestP.center).normalize();
          const toward=navLateral.copy(navOffset).normalize();
          const elevation=toward.dot(navRadial);
          const exclusionRadius=nearestP.r+Math.min(nearestP.r*.08,worldMeters(30000));
          const radius=pos.distanceTo(nearestP.center);
          const horizon=-Math.sqrt(Math.max(0,1-(exclusionRadius/radius)**2));
          if(elevation<horizon+.035){
            // Follow a rising tangent until the direct route clears the limb.
            navDeparture.copy(toward).addScaledVector(navRadial,-elevation);
            if(navDeparture.lengthSq()<1e-8)navDeparture.copy(h).projectOnPlane(navRadial);
            departure=navDeparture.normalize().addScaledVector(navRadial,
              THREE.MathUtils.lerp(.9,.22,THREE.MathUtils.smoothstep(distSurf,60,worldMeters(30000)))).normalize();
            navFrame.copy(frameVelocity);
          }
        }
        if(!departure&&distance>1){
          // Check the cruise corridor far enough ahead to go around bodies
          // the fast path could otherwise cross in a single frame.
          navRoute.copy(navOffset).divideScalar(distance);
          let nearestBlock=distance;
          for(const body of planets){
            if(body===target||body.destroyed)continue;
            navObstacle.copy(body.center).sub(pos);
            const ahead=navObstacle.dot(navRoute),clearance=body.r*(body.blackhole?24:1.13);
            if(ahead<=0||ahead>=nearestBlock||ahead>currentFlightSpeed*6+clearance*4)continue;
            navObstacle.addScaledVector(navRoute,-ahead);
            if(navObstacle.lengthSq()>=clearance*clearance)continue;
            nearestBlock=ahead;
            navDeparture.copy(navObstacle).negate();
            if(navDeparture.lengthSq()<1)navDeparture.copy(smoothUp).projectOnPlane(navRoute);
            if(navDeparture.lengthSq()<1e-6)navDeparture.crossVectors(navRoute,Math.abs(navRoute.y)<.9?frameScratch.localUp:frameScratch.localRight);
            navDeparture.setLength(clearance*1.25).addScaledVector(navRoute,Math.max(clearance,ahead*.65)).normalize();
            departure=navDeparture;
          }
          if(departure)navFrame.copy(frameVelocity);
        }
        autopilot.plan({offset:navOffset,velocity:navVelocity.copy(vel).sub(navFrame),arrivalRadius,
          landing,departure,surface,speedLimit:nearBlackhole?C_WORLD*.985:worldSize(2.4e21),canAccelerate:fuel>1});
        if(autopilot.command.lengthSq()>.01)aim.copy(autopilot.command).normalize();
      }else autopilot.reset();
      if(flightDynamics.rig&&!flightDynamics.rig.initialized&&characterMotion)flightDynamics.rig.initialize(characterMotion.attitude,smoothUp);
      flightDynamics.update(dt,{velocity:vel,gravity:accel,up:smoothUp,move:mv,aim,
        frameVelocity,surface,fuel,heading:h,position:pos,center:nearestP.center,body:nearestP,thrust:wantsThrust,braking,nearBlackhole});
      activeThrustDirection.copy(flightDynamics.direction);
      flightThrottle=flightDynamics.throttle;flightBrake=flightDynamics.brake;
      thrusting=flightDynamics.powered;
      let fuelUsed=flightDynamics.fuelUsed;
      if(guided){
        autopilot.step(dt,navVelocity);
        const closing=navVelocity.dot(autopilot.direction);
        const oldClosing=autopilot.relative.dot(autopilot.direction);
        const remaining=Math.max(0,autopilot.remaining);
        // Account for the trapezoidal integrator when locking onto a world
        // while already moving too fast to stay within the braking envelope.
        const limit=remaining/Math.max(dt,1e-6)+(autopilot.phase==='LANDING'?2.5:0);
        if(autopilot.phase!=='DEPARTURE'&&(closing+oldClosing)*.5>limit){
          navVelocity.addScaledVector(autopilot.direction,Math.min(closing,limit)-closing);
          flightDynamics.previousVelocity.copy(navVelocity).add(navFrame);
        }
        vel.copy(navVelocity).add(navFrame);
        const gaining=navVelocity.lengthSq()>autopilot.relative.lengthSq();
        fuelUsed=gaining&&fuel>1&&autopilot.phase!=='LANDING'?Math.min(1.35*dt,fuel-1):0;
      }
      if(nearestP===earth&&supercell.wind.lengthSq()>1e-6){
        windResponse.copy(supercell.wind).sub(vel);
        if(airCarry!==earth)windResponse.add(earth.velNow);
        windResponse.clampLength(0,supercell.wind.length());
        vel.addScaledVector(windResponse,1-Math.exp(-dt*.85));
      }
      fuel=Math.max(0,fuel-fuelUsed);
      if(fuelUsed>0)lastThrustTime=elapsed;
      else if(elapsed-lastThrustTime>FUEL_REGEN_DELAY)fuel=Math.min(FUEL_MAX,fuel+FUEL_REFILL_AIR*dt);

      if (nearestP === airCarry) tmpV3.copy(vel);
      else tmpV3.copy(vel).sub(nearestP.velNow);
      const speedLimit=nearBlackhole?C_WORLD*.985:Math.min(worldSize(2.4e21),Math.max(worldSize(19500),distSurf*.8));
      const controlledLimit=nearBlackhole||currentFlightSpeed>=worldSize(2.4e21)
        ? speedLimit:Math.max(speedLimit,currentFlightSpeed*1.015);
      if ((!guided||nearBlackhole)&&tmpV3.length() > controlledLimit) {
        const easedSpeed=damp(tmpV3.length(),controlledLimit,nearBlackhole?9:1.2,dt);
        tmpV3.setLength(easedSpeed);
        if (nearestP === airCarry) vel.copy(tmpV3);
        else vel.copy(nearestP.velNow).add(tmpV3);
      }

      prevPos.copy(pos);
      flightDynamics.integrate(pos,vel,dt);
      if(thrusting)lastFacing.lerp(h,1-Math.exp(-4*dt)).normalize();
      // while coasting the heading is kept — no sudden direction snaps

      const travelThisFrame=pos.distanceTo(prevPos);
      for (const p of planets) {
        if (jumpGrace > 0 && p === groundPlanet) continue; // just launched off it
        const n = tmpV.copy(pos).sub(p.center);
        const d = n.length();
        n.normalize();
        // A segment farther than the complete body's bounding sphere cannot hit its relief.
        if(d>p.r*1.35+PLAYER_FEET+travelThisFrame)continue;
        const sr0 = surfaceR(p, n);
        if (sr0 < 0) continue; // open tunnel: fall straight through
        const surf = sr0 + PLAYER_FEET;
        const vr = (p === airCarry ? tmpV2.copy(vel) : tmpV2.copy(vel).sub(p.velNow)).dot(n);
        if (d <= surf + .02 || (vr < 0 && segHitsSphere(prevPos, pos, p.center, surf))) {
          const contact=findSurfaceContact(p,prevPos,pos,new THREE.Vector3());
          landOn(p,contact);
          break;
        }
      }
      // There is no physical map wall. Floating-origin rebasing keeps travel
      // numerically stable at intergalactic scales; reset only corrupted state.
      if (!Number.isFinite(pos.lengthSq())) { spawnOn(homePlanet()); }
    }

    // Stream from the final post-physics position. Updating before movement
    // left the terrain one frame behind exactly when landing at high speed.
    const terrainStart=profileEnabled?performance.now():0;
    // Only motion across the surface requires larger, coarser flight tiles.
    const surfaceNormal=tmpV.copy(pos).sub(earth.center).normalize();
    const surfaceVelocity=tmpV2.copy(vel);
    if(airCarry!==earth)surfaceVelocity.sub(earth.velNow);
    const groundTrackSpeed=surfaceVelocity.cross(surfaceNormal).length();
    const terrainChanged=(!overview||overviewDist<600)&&
      updateEarthSurfaceTiles(!grounded?groundTrackSpeed:0,loaderHidden?2.5:8);
    if(terrainChanged&&grounded&&groundPlanet===earth&&!earthInWater&&!earth.craters?.length){
      const contact=earthLoadedSurfaceRadius(earthTileN);
      if(contact!==null){
        // Feet follow the new triangles immediately. Ease the camera through
        // that height change so the whole landscape doesn't jump on screen.
        terrainCameraOffset=THREE.MathUtils.clamp(
          terrainCameraOffset+pos.distanceTo(earth.center)-contact-PLAYER_FEET,-2,2);
        pos.copy(earth.center).addScaledVector(up,contact+PLAYER_FEET);
        prevPos.copy(pos);
      }
    }
    const detailBody=grounded?groundPlanet:nearestP;
    const surfaceChanged=planetGround.update(detailBody!==earth&&!detailBody.emissive&&!detailBody.destroyed&&
      (!overview||overviewDist<18000)&&pos.distanceToSquared(detailBody.center)<(detailBody.r*1.5+18500)**2
      ?detailBody:null,pos,elapsed,terrainRadiusPreference);
    if(surfaceChanged&&grounded&&detailBody!==earth&&!cloudWorld(detailBody)){
      const radial=frameScratch.groundN.copy(pos).sub(detailBody.center).normalize();
      const surface=surfaceR(detailBody,radial);
      if(surface>0){
        pos.copy(detailBody.center).addScaledVector(radial,surface+PLAYER_FEET);
        prevPos.copy(pos);
      }
    }
    if(profileEnabled)profileTerrain=performance.now()-terrainStart;

    // ---------- Local lighting at the astronaut ----------
    if(earthEvent&&pos.distanceToSquared(earth.center)>(earth.r+worldMeters(250000))**2)clearEarthEvent();
    const illuminationStar=nearestStarTo(pos);
    const eclipseVisibility=stellarVisibility(pos,illuminationStar,nearestP);
    if(earthEvent?.solarOffset!==undefined){
      const coverage=Math.round((1-eclipseVisibility)*100);
      const label=coverage>0?coverage+'% of Sun covered':'Sun clear';
      if(earthEventReadout.textContent!==label)earthEventReadout.textContent=label;
    }
    const skyProfile=window.GodmanSkyProfile(nearestP);
    const atmosphericDepth=skyProfile?worldMeters(skyProfile.top):1;
    lightingUp.copy(pos).sub(nearestP.center);
    const bodyAltitude=Math.max(0,lightingUp.length()-nearestP.r);
    lightingUp.normalize();
    lightingSun.copy(illuminationStar.center).sub(pos);
    const starDistance=lightingSun.length();
    lightingSun.normalize();
    const sunHeight=THREE.MathUtils.clamp(lightingUp.dot(lightingSun),-1,1);
    const immersion=skyProfile?1-THREE.MathUtils.smoothstep(Math.max(0,distSurf),atmosphericDepth*.12,atmosphericDepth*1.25):0;
    const ambientEclipse=Math.max(.028,eclipseVisibility);
    const skyFactor=immersion*window.GodmanSkyDaylight(sunHeight)*ambientEclipse;
    earthWaterDaylight.value=skyFactor;

    // ---------- Asteroids & explosions ----------
    for (let i = asteroids.length - 1; i >= 0; i--) {
      const a = asteroids[i];
      a.tLeft -= dt;
      if (a.tLeft > 0.05) {
        a.n.copy(a.nL).applyQuaternion(a.tgt.mesh.quaternion); // ride the planet's rotation
        a.vel.copy(a.tgt.center).addScaledVector(a.n, surfaceR(a.tgt, a.n)).sub(a.w).divideScalar(a.tLeft);
      }
      a.w.addScaledVector(a.vel, dt);
      a.mesh.rotation.x += dt * 3; a.mesh.rotation.y += dt * 2;
      a.mesh.position.copy(a.w).sub(pos);
      const nA = a.w.clone().sub(a.tgt.center).normalize();
      const srA2 = surfaceR(a.tgt, nA);
      if (srA2 >= 0 && a.w.distanceTo(a.tgt.center) <= srA2 + a.size) {
        explode(a.tgt, nA, a.size);
        scene.remove(a.mesh);
        asteroids.splice(i, 1);
      }
    }
    for (let i = booms.length - 1; i >= 0; i--) {
      const b = booms[i];
      b.age += dt;
      const k2 = b.age / b.dur;
      b.spr.scale.setScalar(b.base * (0.3 + k2 * 2.4));
      b.spr.material.opacity = Math.max(0, 1 - k2);
      b.spr.position.copy(b.w).sub(pos);
      if (b.age > b.dur) { scene.remove(b.spr); booms.splice(i, 1); }
    }
    for (let i = debris.length - 1; i >= 0; i--) {
      const dd = debris[i];
      dd.age += dt;
      dd.w.addScaledVector(dd.vel, dt);
      dd.mesh.rotation.x += dd.spin.x * dt;
      dd.mesh.rotation.y += dd.spin.y * dt;
      dd.mesh.position.copy(dd.w).sub(pos);
      if (dd.age > 10) { scene.remove(dd.mesh); debris.splice(i, 1); }
    }
    boomAge += dt;
    boomLight.intensity = Math.max(0, 1 - boomAge / boomDur) * 4;
    boomLight.position.copy(boomW).sub(pos);

    // ---------- Animations ----------
    // The old backpack nozzle belongs only to the hidden fallback character.
    // The visible authored astronaut uses hand and foot repulsors below.
    flame.visible = false;

    if (!grounded) airborneTime += dt;
    if (grounded && !wasGrounded) {
      airborneTime = 0;
    }
    wasGrounded = grounded;
    takeoffBlend *= Math.exp(-6.5 * dt);
    squash *= Math.exp(-5.5 * dt);
    landingAge+=dt;
    if(landingStrength>0){
      const compressionTime=.15+landingStrength*.07;
      const compression=landingAge<compressionTime
        ? Math.sin(Math.max(0,landingAge)/compressionTime*Math.PI*.5)
        : Math.exp(-(landingAge-compressionTime)*3.7);
      squash=Math.max(squash,landingStrength*compression);
      if(landingAge>1.35)landingStrength=0;
    }

    const atmosphericPose=nearestP.atmosphere&&!nearestP.isStar
      ? 1-THREE.MathUtils.smoothstep(Math.max(0,distSurf),nearestP.r*.008,nearestP.r*.025):0;
    spacePoseBlend=damp(spacePoseBlend,1-atmosphericPose,2.5,dt);
    const leanTarget = earthInWater
      ? .38+Math.min(.42,groundSpeedNow*.055)
      : (!grounded && thrusting)
      ? .95 * (1 - Math.max(0, Math.min(1, activeThrustDirection.dot(smoothUp))))
      : (!grounded ? .08+.15*atmosphericPose : 0);
    lean = damp(lean, leanTarget, 5, dt);


    if(!characterMotion){
    const k = 10;
    const runRequested=grounded&&!earthInWater&&(keys.ShiftLeft||keys.ShiftRight)&&groundSpeedNow>WALK_SPEED*.7;
    const runFrac=runRequested?Math.max(.3,Math.min(1,
      (groundSpeedNow-WALK_SPEED*.7)/(RUN_SPEED-WALK_SPEED*.7))):0;
    if (earthInWater) {
      // Alternating arm recovery and flutter kick, with buoyant vertical lag.
      walkPhase+=dt*(groundSpeedNow>0?3.7:1.15);const sw=Math.sin(walkPhase),stroke=Math.sin(walkPhase*.5);
      rig.legL.hip.rotation.x=damp(rig.legL.hip.rotation.x,sw*.34,7,dt);
      rig.legR.hip.rotation.x=damp(rig.legR.hip.rotation.x,-sw*.34,7,dt);
      rig.legL.knee.rotation.x=damp(rig.legL.knee.rotation.x,-.28-Math.max(0,-sw)*.42,7,dt);
      rig.legR.knee.rotation.x=damp(rig.legR.knee.rotation.x,-.28-Math.max(0,sw)*.42,7,dt);
      rig.armL.sh.rotation.x=damp(rig.armL.sh.rotation.x,-.28+stroke*.72,6,dt);
      rig.armR.sh.rotation.x=damp(rig.armR.sh.rotation.x,-.28-stroke*.72,6,dt);
      rig.armL.sh.rotation.z=damp(rig.armL.sh.rotation.z,-.68-stroke*.22,6,dt);
      rig.armR.sh.rotation.z=damp(rig.armR.sh.rotation.z,.68-stroke*.22,6,dt);
      rig.armL.el.rotation.x=damp(rig.armL.el.rotation.x,.42+Math.max(0,-stroke)*.58,6,dt);
      rig.armR.el.rotation.x=damp(rig.armR.el.rotation.x,.42+Math.max(0,stroke)*.58,6,dt);
      rig.torso.rotation.x=damp(rig.torso.rotation.x,.08,6,dt);rig.torso.rotation.z=damp(rig.torso.rotation.z,sw*.025,6,dt);
      rig.torso.position.y=damp(rig.torso.position.y,1.43+Math.sin(elapsed*1.8)*.045,5,dt);
      rig.head.rotation.x=damp(rig.head.rotation.x,.26,6,dt);
    } else if (grounded && groundSpeedNow > 0) {
      // walk / run cycle with bending knees & elbows
      walkPhase += groundSpeedNow * dt * 0.55;
      const sw = Math.sin(walkPhase);
      const swB = Math.sin(walkPhase + Math.PI);
      const amp = 0.5 + runFrac * 0.3;
      rig.legL.hip.rotation.x = damp(rig.legL.hip.rotation.x,  sw * amp, 14, dt);
      rig.legR.hip.rotation.x = damp(rig.legR.hip.rotation.x, swB * amp, 14, dt);
      rig.legL.knee.rotation.x = damp(rig.legL.knee.rotation.x, -Math.max(0, -sw) * (0.9 + runFrac * 0.5), 14, dt);
      rig.legR.knee.rotation.x = damp(rig.legR.knee.rotation.x, -Math.max(0, -swB) * (0.9 + runFrac * 0.5), 14, dt);
      rig.armL.sh.rotation.x = damp(rig.armL.sh.rotation.x, swB * amp * 0.8, 14, dt);
      rig.armR.sh.rotation.x = damp(rig.armR.sh.rotation.x,  sw * amp * 0.8, 14, dt);
      rig.armL.el.rotation.x = damp(rig.armL.el.rotation.x, 0.3 + Math.max(0, swB) * 0.55, 14, dt);
      rig.armR.el.rotation.x = damp(rig.armR.el.rotation.x, 0.3 + Math.max(0, sw) * 0.55, 14, dt);
      rig.armL.sh.rotation.z = damp(rig.armL.sh.rotation.z, -0.12, k, dt);
      rig.armR.sh.rotation.z = damp(rig.armR.sh.rotation.z, 0.12, k, dt);
      rig.torso.rotation.x = damp(rig.torso.rotation.x, -(0.06 + runFrac * 0.16), k, dt);
      rig.torso.rotation.z = damp(rig.torso.rotation.z, sw * 0.05, k, dt);
      rig.torso.position.y = 1.55 + Math.abs(sw) * (0.05 + runFrac * 0.05);
      rig.head.rotation.x = damp(rig.head.rotation.x, 0.06 + runFrac * 0.12, k, dt);
    } else if (grounded) {
      // idle breathing / deep crouch while charging a jump
      const crouch = charge;
      rig.legL.hip.rotation.x = damp(rig.legL.hip.rotation.x, crouch * 0.9, 12, dt);
      rig.legR.hip.rotation.x = damp(rig.legR.hip.rotation.x, crouch * 0.9, 12, dt);
      rig.legL.knee.rotation.x = damp(rig.legL.knee.rotation.x, -crouch * 1.5, 12, dt);
      rig.legR.knee.rotation.x = damp(rig.legR.knee.rotation.x, -crouch * 1.5, 12, dt);
      rig.armL.sh.rotation.x = damp(rig.armL.sh.rotation.x, charging ? -0.9 : Math.sin(elapsed * 1.8) * 0.03, 10, dt);
      rig.armR.sh.rotation.x = damp(rig.armR.sh.rotation.x, charging ? -0.9 : Math.sin(elapsed * 1.8 + 0.7) * 0.03, 10, dt);
      rig.armL.el.rotation.x = damp(rig.armL.el.rotation.x, charging ? 0.2 : 0.28 + Math.sin(elapsed * 1.8) * 0.04, 10, dt);
      rig.armR.el.rotation.x = damp(rig.armR.el.rotation.x, charging ? 0.2 : 0.28 + Math.sin(elapsed * 1.8 + 1) * 0.04, 10, dt);
      rig.armL.sh.rotation.z = damp(rig.armL.sh.rotation.z, charging ? -0.3 : -0.12, 10, dt);
      rig.armR.sh.rotation.z = damp(rig.armR.sh.rotation.z, charging ? 0.3 : 0.12, 10, dt);
      rig.torso.rotation.x = damp(rig.torso.rotation.x, -crouch * 0.35, 10, dt);
      rig.torso.rotation.z = damp(rig.torso.rotation.z, 0, k, dt);
      rig.torso.position.y = damp(rig.torso.position.y, 1.55 - crouch * 0.3 + Math.sin(elapsed * 2) * 0.02, 10, dt);
      rig.head.rotation.x = damp(rig.head.rotation.x, charging ? 0.3 : Math.sin(elapsed * 1.2) * 0.04, 8, dt);
    } else if (takeoffBlend > 0.025 && !thrusting) {
      // The body extends out of the charged crouch before settling into flight.
      const t = takeoffBlend;
      rig.legL.hip.rotation.x = damp(rig.legL.hip.rotation.x, 0.05, 13, dt);
      rig.legR.hip.rotation.x = damp(rig.legR.hip.rotation.x, 0.02, 13, dt);
      rig.legL.knee.rotation.x = damp(rig.legL.knee.rotation.x, -0.08, 13, dt);
      rig.legR.knee.rotation.x = damp(rig.legR.knee.rotation.x, -0.1, 13, dt);
      rig.armL.sh.rotation.x = damp(rig.armL.sh.rotation.x, -0.35 * t, 10, dt);
      rig.armR.sh.rotation.x = damp(rig.armR.sh.rotation.x, -0.35 * t, 10, dt);
      rig.armL.sh.rotation.z = damp(rig.armL.sh.rotation.z, -0.35, 10, dt);
      rig.armR.sh.rotation.z = damp(rig.armR.sh.rotation.z, 0.35, 10, dt);
      rig.torso.rotation.x = damp(rig.torso.rotation.x, -0.08, 10, dt);
      rig.torso.rotation.z = damp(rig.torso.rotation.z, 0, 10, dt);
      rig.torso.position.y = damp(rig.torso.position.y, 1.58, 12, dt);
      rig.head.rotation.x = damp(rig.head.rotation.x, 0.08, 10, dt);
    } else if (thrusting) {
      // superman cruise: arms swept back, legs trailing, head up
      rig.legL.hip.rotation.x = damp(rig.legL.hip.rotation.x, -0.12, 8, dt);
      rig.legR.hip.rotation.x = damp(rig.legR.hip.rotation.x, -0.2, 8, dt);
      rig.legL.knee.rotation.x = damp(rig.legL.knee.rotation.x, -0.15, 8, dt);
      rig.legR.knee.rotation.x = damp(rig.legR.knee.rotation.x, -0.25, 8, dt);
      rig.armL.sh.rotation.x = damp(rig.armL.sh.rotation.x, -0.35, 8, dt);
      rig.armR.sh.rotation.x = damp(rig.armR.sh.rotation.x, -0.35, 8, dt);
      rig.armL.el.rotation.x = damp(rig.armL.el.rotation.x, 0.3 + Math.sin(elapsed * 3.2) * 0.08, 8, dt);
      rig.armR.el.rotation.x = damp(rig.armR.el.rotation.x, 0.3 + Math.sin(elapsed * 3.2 + 0.9) * 0.08, 8, dt);
      rig.armL.sh.rotation.z = damp(rig.armL.sh.rotation.z, -0.55 - Math.sin(elapsed * 3.2) * 0.06, 8, dt);
      rig.armR.sh.rotation.z = damp(rig.armR.sh.rotation.z, 0.55 + Math.sin(elapsed * 3.2 + 0.9) * 0.06, 8, dt);
      rig.torso.rotation.x = damp(rig.torso.rotation.x, 0.1, 8, dt);
      rig.torso.rotation.z = damp(rig.torso.rotation.z, Math.sin(elapsed * 3) * 0.05, 8, dt);
      rig.torso.position.y = damp(rig.torso.position.y, 1.55, k, dt);
      rig.head.rotation.x = damp(rig.head.rotation.x, 0.5, 8, dt);
    } else {
      // Ballistic flight: relaxed on ascent, gradually preparing the legs for impact.
      const verticalSpeed = vel.dot(smoothUp);
      const flightSettled = Math.min(1, airborneTime / 0.35);
      const prepare = Math.max(0, Math.min(1, (4 - verticalSpeed) / 18)) * flightSettled;
      rig.legL.hip.rotation.x = damp(rig.legL.hip.rotation.x, 0.06 + prepare * 0.4, 7, dt);
      rig.legR.hip.rotation.x = damp(rig.legR.hip.rotation.x, 0.03 + prepare * 0.42, 7, dt);
      rig.legL.knee.rotation.x = damp(rig.legL.knee.rotation.x, -0.12 - prepare * 0.62, 7, dt);
      rig.legR.knee.rotation.x = damp(rig.legR.knee.rotation.x, -0.1 - prepare * 0.66, 7, dt);
      rig.armL.sh.rotation.x = damp(rig.armL.sh.rotation.x, -0.08 + prepare * 0.18, 6, dt);
      rig.armR.sh.rotation.x = damp(rig.armR.sh.rotation.x, -0.06 + prepare * 0.18, 6, dt);
      rig.armL.sh.rotation.z = damp(rig.armL.sh.rotation.z, -0.48 - prepare * 0.2, 6, dt);
      rig.armR.sh.rotation.z = damp(rig.armR.sh.rotation.z, 0.48 + prepare * 0.2, 6, dt);
      rig.armL.el.rotation.x = damp(rig.armL.el.rotation.x, 0.25 + prepare * 0.18, 6, dt);
      rig.armR.el.rotation.x = damp(rig.armR.el.rotation.x, 0.25 + prepare * 0.18, 6, dt);
      rig.torso.rotation.x = damp(rig.torso.rotation.x, -0.04 + prepare * 0.14, 6, dt);
      rig.torso.rotation.z = damp(rig.torso.rotation.z, 0, 6, dt);
      rig.torso.position.y = damp(rig.torso.position.y, 1.55, k, dt);
      rig.head.rotation.x = damp(rig.head.rotation.x, 0.08 + prepare * 0.08, 6, dt);
    }
    // landing impact: knees absorb the hit
    if (squash > 0) {
      rig.legL.knee.rotation.x = Math.min(rig.legL.knee.rotation.x, -squash * 1.2);
      rig.legR.knee.rotation.x = Math.min(rig.legR.knee.rotation.x, -squash * 1.2);
      rig.legL.hip.rotation.x = Math.max(rig.legL.hip.rotation.x, squash * 0.7);
      rig.legR.hip.rotation.x = Math.max(rig.legR.hip.rotation.x, squash * 0.7);
      rig.torso.rotation.x = Math.min(rig.torso.rotation.x, -squash * 0.3);
      rig.torso.position.y = Math.min(rig.torso.position.y, 1.55 - squash * 0.18);
      rig.armL.sh.rotation.x = Math.max(rig.armL.sh.rotation.x, squash * 0.2);
      rig.armR.sh.rotation.x = Math.max(rig.armR.sh.rotation.x, squash * 0.2);
    }

    // hold the blaster out in front while it's equipped
    if (laserEquipped) {
      rig.armR.sh.rotation.x = damp(rig.armR.sh.rotation.x, 1.5, 12, dt);
      rig.armR.sh.rotation.z = damp(rig.armR.sh.rotation.z, 0.06, 12, dt);
      rig.armR.el.rotation.x = damp(rig.armR.el.rotation.x, 0.05, 12, dt);
    }

    } // procedural fallback only

    if(profileEnabled)profileAnimation=performance.now();
    if(authoredSuitRoot&&authoredSuitMixer){
      // The idle take supplies breathing/finger detail. A single contact-aware
      // controller owns all limb poses, rather than competing clip overrides.
      useAuthoredSuitAction('idle',.25,.75,dt);
      authoredSuitMixer.update(dt);
    }

    // ---- Player orientation ----
    tmpV.copy(lastFacing).addScaledVector(smoothUp, -lastFacing.dot(smoothUp));
    if (tmpV.lengthSq() > 1e-4) lastFacing.copy(tmpV).normalize();
    else lastFacing.copy(h);
    const q1 = frameScratch.playerQ.setFromUnitVectors(frameScratch.localUp, smoothUp);
    const f0 = frameScratch.playerForward.copy(frameScratch.localForward).applyQuaternion(q1);
    f0.addScaledVector(smoothUp, -f0.dot(smoothUp)).normalize();
    const crossV = frameScratch.playerCross.crossVectors(f0, lastFacing);
    const ang = Math.atan2(crossV.dot(smoothUp), f0.dot(lastFacing));
    const qYaw = frameScratch.yawQ.setFromAxisAngle(smoothUp, ang);
    const qLean = frameScratch.leanQ.setFromAxisAngle(frameScratch.localRight, -lean);
    player.quaternion.copy(qYaw.multiply(q1));
    if(!characterMotion)player.quaternion.multiply(qLean);
    player.position.set(0, 0, 0);
    const sy = 1 - 0.025 * charge;
    // Sagittarius A* is supermassive: the tidal gradient across a human at
    // its horizon is far too small to justify the old four-times character
    // stretch. Keep the body rigid until the irreversible capture event.
    player.scale.set(PSCALE, PSCALE * sy, PSCALE);
    if(characterMotion){
      flightInverse.copy(player.quaternion).invert();
      flightLocalDirection.copy(activeThrustDirection).applyQuaternion(flightInverse);
      player.scale.setScalar(PSCALE);
      let animationHeight=grounded?0:Infinity;
      if(!grounded&&!nearestP.deadly&&distSurf<500&&!cloudWorld(nearestP)){
        frameScratch.playerForward.copy(pos).sub(nearestP.center).normalize();
        const animationSurface=surfaceR(nearestP,frameScratch.playerForward);
        if(animationSurface>=0)animationHeight=Math.max(0,pos.distanceTo(nearestP.center)-animationSurface-PLAYER_FEET);
      }
      const animationVerticalSpeed=grounded?0:vel.dot(smoothUp)-(nearestP===airCarry?0:nearestP.velNow.dot(smoothUp));
      const timeToContact=animationVerticalSpeed<-.5?animationHeight/-animationVerticalSpeed:Infinity;
      landingPose.age=landingAge;
      landingPose.strength=landingStrength;
      landingPose.flare=!grounded&&!earthInWater?1-THREE.MathUtils.smoothstep(timeToContact,.08,.85):0;
      landingPose.tuck=0;
      if(!grounded)landingPose.roll=false;
      if(landingPose.flare>0){
        landingPose.travel.copy(vel);
        if(nearestP!==airCarry)landingPose.travel.sub(nearestP.velNow);
        landingPose.travel.addScaledVector(smoothUp,-landingPose.travel.dot(smoothUp));
        if(!flightDynamics.hovering&&landingPose.travel.lengthSq()>12.25&&Math.abs(flightDynamics.rig.bodyUp.dot(smoothUp))<.63){
          landingPose.tuck=landingPose.flare;
          landingPose.flare=0;
        }
      }
      characterMotion.orient(dt,player.quaternion,smoothUp,activeThrustDirection,vel,grounded,earthInWater,spacePoseBlend,flightDynamics.coordinated?flightDynamics.rig:null,landingPose);
      characterMotion.update(dt,{grounded,charge:0,launchCharge:charging?charge:flightDynamics.launchCharge,launchAge:charging?-1:flightDynamics.launchAge,rocketLaunch:flightDynamics.launchAge<.85,hoverHold:flightDynamics.hoverLocked,brakeReach:flightDynamics.brakeReach,brakeDirection:flightDynamics.brakeDirection,landingPose,landing:squash,speed:groundSpeedNow,
        airTime:airborneTime,space:spacePoseBlend,powered:thrusting,throttle:flightThrottle,brake:flightBrake,
        height:animationHeight,verticalSpeed:animationVerticalSpeed,
        water:earthInWater,laser:laserEquipped,turn:flightLocalDirection.x});
    }
    updateAuthoredRepulsors(dt,thrusting&&!earthInWater);
    if(profileEnabled)profileAnimation=performance.now()-profileAnimation;

    const nearAtmosphere=!!skyProfile&&distSurf<atmosphericDepth*1.5;
    const earthLighting=nearestP===earth&&nearAtmosphere;
    const twilight=earthLighting?window.GodmanPhysicalLighting.earthTwilight(sunHeight):0;
    // The bright side of the twilight sky is closer to the sunward horizon.
    skyLight.position.copy(lightingUp).addScaledVector(lightingSun,twilight*skyFactor*.24);
    const earthHorizon=nearestP===earth;
    const starAngularRadius=Math.asin(THREE.MathUtils.clamp(illuminationStar.r/starDistance,.001,.1));
    const lightingModel=window.GodmanPhysicalLighting;
    const directDay=earthHorizon?lightingModel.earthSunVisibility(sunHeight,distSurf,earth.r,starAngularRadius):
      THREE.MathUtils.smoothstep(sunHeight,nearAtmosphere?-.025:0,nearAtmosphere?.10:.015);
    lunarSunDirection.value.copy(sun.center).sub(moon.center);
    lunarSolarAngle.value=Math.asin(Math.min(1,sun.r/lunarSunDirection.value.length()));
    lunarSunDirection.value.normalize();
    lunarEarthOffset.value.copy(earth.center).sub(moon.center).divideScalar(moon.r);
    moonToEarth.copy(lunarEarthOffset.value).normalize();
    lunarEclipse.value=moonToEarth.dot(lunarSunDirection.value)>.999?stellarVisibility(moon.center,sun,moon):1;
    moonlight.intensity=0;
    if(earthLighting&&skyFactor<.15&&!moon.destroyed){
      observerToMoon.copy(moon.center).sub(pos);
      const moonDistance=observerToMoon.length();
      observerToMoon.divideScalar(moonDistance);
      const moonHeight=lightingUp.dot(observerToMoon);
      const moonAngle=lightingModel.horizonAngle(moonHeight,distSurf,earth.r);
      const lunarLight=lightingModel.lunarIrradiance(-observerToMoon.dot(lunarSunDirection.value),
        moonAngle,moonDistance/moon.orbit.R,skyFactor,lunarEclipse.value);
      const air=lightingModel.earthAirColumn(moonHeight,bodyAltitude*metersPerUnit,earth.r*metersPerUnit);
      moonlight.color.setRGB(.92,.94*Math.exp(-air*.017),Math.exp(-air*.042));
      moonlight.position.copy(observerToMoon);
      // Artistic night adaptation keeps the landscape just visible in
      // moonlight. The shoulder beam still supplies navigation light.
      moonlight.intensity=.055*lunarLight*immersion*Math.exp(-air*.022);
    }
    moonlight.visible=moonlight.intensity>.0001;
    let groundAlbedo=null;
    if(earthLighting&&skyFactor>.001){
      lightingPlanetInverse.copy(earth.mesh.quaternion).invert();
      lightingGroundDirection.copy(lightingUp).applyQuaternion(lightingPlanetInverse);
      if(earthAlbedoLocal(lightingGroundDirection,lightingGroundAlbedo))groundAlbedo=lightingGroundAlbedo;
    }
    physicalLighting.update({dt:dt,star:illuminationStar,distance:starDistance,au:AU,
      twilight:twilight,skyTint:skyProfile?skyProfile.tint:0xa9d2ff,
      earth:earthHorizon,altitude:bodyAltitude*metersPerUnit,planetRadius:nearestP.r*metersPerUnit,groundAlbedo,
      skyFactor:skyFactor,surface:earthHorizon||!nearestP.isStar&&distSurf<nearestP.r*.08,nearAtmosphere:nearAtmosphere?1:0,sunHeight:sunHeight,directDay:directDay,eclipse:eclipseVisibility});
    characterLightTarget.position.copy(smoothUp).multiplyScalar(1.1);
    characterKey.position.copy(characterLightTarget.position).addScaledVector(lightingSun,12);
    characterKey.castShadow=adaptiveQuality.userMax>=1.5&&characterKey.intensity>.02;

    // ---- Camera ----
    camDist=damp(camDist,camDistTarget,10,dt);
    const localFlight=distSurf<2e4;
    const cameraSpeed=grounded?groundSpeedNow+landingSlide.length():
      (localFlight&&nearestP!==airCarry?tmpV2.copy(vel).sub(nearestP.velNow).length():vel.length());
    const speedFov=grounded?Math.min(4,cameraSpeed*.12):Math.min(16,Math.log10(cameraSpeed+1)*3.2);
    const eventFraming=earthEventAim&&earthEvent&&!overview;
    if(earthEvent){
      const viewAction=eventFraming?'Ground view':'Sky view';
      if(eventViewLabel.textContent!==viewAction)eventViewLabel.textContent=viewAction;
    }
    crosshair.style.display=overview||eventFraming?'none':'block';
    const targetFov=eventFraming&&earthEvent.id!=='sunset'&&earthEvent.id!=='tornado'?8:60+speedFov+(thrusting?2.5:0)-(charging?2:0);
    const nextFov=damp(camera.fov,targetFov,5,dt);
    if(Math.abs(nextFov-camera.fov)>.015){camera.fov=nextFov;camera.updateProjectionMatrix();}
    terrainCameraOffset=damp(terrainCameraOffset,0,9,dt);
    const lookTarget = frameScratch.lookTarget.copy(smoothUp).multiplyScalar(1.6+terrainCameraOffset);
    if (overview) {
      // far-out orbit view centred on the player
      // Ease logarithmically so the first frame moves a few metres rather
      // than jumping from the astronaut straight to a planet-sized distance.
      overviewDist=Math.exp(damp(Math.log(overviewDist),Math.log(overviewZoomTarget),7,dt));
      const oq = frameScratch.overviewQ.setFromAxisAngle(smoothUp, -oyaw);
      const od = frameScratch.overviewDir.copy(fwdRef).applyQuaternion(oq).normalize();
      const ocp = Math.cos(opitch), osp = Math.sin(opitch);
      camera.position.set(0, 0, 0)
        .addScaledVector(od, -overviewDist * ocp)
        .addScaledVector(smoothUp, overviewDist * osp);
      camera.up.copy(smoothUp);
      camera.lookAt(0, 0, 0);
    } else {
      const cp = Math.cos(pitch), sp = Math.sin(pitch);
      camera.position.copy(lookTarget)
        .addScaledVector(h, -camDist * cp)
        .addScaledVector(smoothUp, camDist * sp);
      {
        const p = nearestP;
        const head = tmpV2.copy(pos).addScaledVector(smoothUp, 1.6);
        const boom = tmpV.copy(camera.position).add(pos).sub(head);
        const boomLen = boom.length();
        if (boomLen > 0.001 && !cloudWorld(p) && (p.craters||planetGround.mesh&&planetGround.body===p)) {
          boom.divideScalar(boomLen);
          let allow = boomLen;
          for (let s2 = 1; s2 <= 12; s2++) {
            tmpV3.copy(head).addScaledVector(boom, boomLen * s2 / 12);
            const dC = tmpV3.distanceTo(p.center);
            tmpV3.sub(p.center).normalize();
            const sr2 = surfaceR(p, tmpV3);
            if (sr2 >= 0 && dC < sr2 + 3) { allow = boomLen * (s2 - 1) / 12; break; }
          }
          if (allow < boomLen) {
            camera.position.copy(head).addScaledVector(boom, Math.max(allow, 2)).sub(pos);
          }
        } else if (boomLen > 0.001 && !cloudWorld(p)) {
          // simple radial clamp on pristine planets
          const camWorld = tmpV3.copy(camera.position).add(pos);
          const d = camWorld.distanceTo(p.center);
          if (d < p.r + 1) {
            camWorld.sub(p.center).normalize();
            camera.position.copy(p.center).addScaledVector(camWorld, p.r + 1).sub(pos);
          }
        }
        // Final terrain-aware safety clamp. The boom test above prevents most
        // intersections; this guarantees that steep slopes and fast camera
        // movement can never leave the camera below the rendered surface.
        const camWorld=tmpV3.copy(camera.position).add(pos);
        const camN=tmpV.copy(camWorld).sub(p.center);
        const camRadius=camN.length();
        if(camRadius>0&&distSurf<worldSize(5000)&&!cloudWorld(p)){
          camN.divideScalar(camRadius);
          const camGround=surfaceR(p,camN);
          if(camGround>=0&&camRadius<camGround+1.25){
            camera.position.copy(p.center).addScaledVector(camN,camGround+1.25).sub(pos);
          }
        }
      }
      camera.up.copy(smoothUp);
      if(eventFraming){
        const subject=earthEvent.lunarOffset!==undefined||earthEvent.crescentOffset!==undefined?moon:sun;
        if(earthEvent.id==='tornado')camera.lookAt(earthEventAimPoint.copy(supercell.worldCenter).sub(pos).addScaledVector(smoothUp,worldMeters(650)));
        else camera.lookAt(earthEventAimPoint.copy(subject.center).sub(pos));
      }else camera.lookAt(lookTarget);
    }
    // C-view used to leave camDir at the last third-person orientation. The
    // black-hole visibility test then believed the hole was behind the camera
    // at otherwise valid overview angles and removed the entire lens pass.
    camera.getWorldDirection(camDir);
    shoulderFlashlight.update(overview?lastFacing:camDir);
    if(terrainFlashlightShadows!==headlamp.castShadow){
      terrainFlashlightShadows=headlamp.castShadow;
      for(const tile of earthSurfaceTiles.tiles.values())tile.mesh.castShadow=terrainFlashlightShadows;
    }

    // Keep the relativistic ray-tracing surface perpendicular to the view and
    // express the physical disk normal in the shader's camera-aligned frame.
    if (blackhole.lensingMesh) {
      blackhole.lensingMesh.quaternion.copy(camera.quaternion);
      blackhole.lensingMaterial.uniforms.time.value = elapsed;
      tmpQ.copy(camera.quaternion).invert();
      blackhole.lensingMaterial.uniforms.diskNormal.value
        .copy(blackhole.diskNormalWorld).applyQuaternion(tmpQ).normalize();
      blackhole.lensingMaterial.uniforms.galacticPole.value.copy(milkyNormal).applyQuaternion(tmpQ);
    }

    // ---- Orbital laser ----
    if (laserEquipped) ensureLaser();
    if (laserBeam) {
      if (laserFiring && laserEquipped && document.pointerLockElement && !overview) {
        let tgt = null, bestT = Infinity;
        const laserOrigin=new THREE.Vector3().copy(camera.position).add(pos);
        for (const p of planets) {
          if (p.isStar || p.destroyed) continue;
          const t = raySphere(laserOrigin, camDir, p.center, p.r);
          if (t > 0 && t < bestT) { bestT = t; tgt = p; }
        }
        // beam starts at the gun muzzle held in the player's hand
        const aR = (rig.gunTip ? rig.gunTip.getWorldPosition(new THREE.Vector3())
                               : new THREE.Vector3().copy(smoothUp).multiplyScalar(0.5));
        let endW;
        if (tgt) {
          endW = laserOrigin.clone().addScaledVector(camDir, bestT);
          const hitN=endW.clone().sub(tgt.center).normalize();
          if(laserHeatTarget!==tgt){laserHeatTarget=tgt;laserHeat=0;}
          laserHeat=Math.min(LASER_HEAT_TIME,laserHeat+dt);
          const heat=laserHeat/LASER_HEAT_TIME;
          if(elapsed-lastLaserDeform>=LASER_DEFORM_INTERVAL){
            const wound=deformCrater(tgt,hitN,Math.max(12,tgt.r*.00035),true);
            if(wound)scorchTexture(tgt,wound.n,wound.R);
            lastLaserDeform=elapsed;
          }
          laserGlow.visible = true;
          laserGlow.position.copy(endW).sub(pos);
          const gs = Math.max(1.2,Math.min(tgt.r*.002,2+laserGlow.position.length()*.008));
          laserGlow.scale.set(gs, gs, 1);
          laserGlow.material.opacity=.62+heat*.38;
          laserGlow.material.rotation=elapsed*(2.5+heat*5);
        } else {
          endW = new THREE.Vector3().copy(pos).addScaledVector(camDir, 5e6);
          if (laserGlow) laserGlow.visible = false;
          laserHeat=Math.max(0,laserHeat-dt*1.8);
          if(laserHeat===0)laserHeatTarget=null;
        }
        const seg = new THREE.Vector3().copy(endW).sub(pos).sub(aR);
        const len = Math.max(seg.length(), 0.001);
        laserBeam.visible = true;
        laserBeam.position.copy(aR);
        laserBeam.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), seg.clone().normalize());
        const rad = Math.max(0.035,Math.min(80,len*.00042));
        laserBeam.scale.set(rad, len, rad);
        laserBeam.material.opacity=.7+.22*Math.sin(elapsed*38)*Math.sin(elapsed*38);
      } else {
        laserBeam.visible = false;
        if (laserGlow) laserGlow.visible = false;
        laserHeat=Math.max(0,laserHeat-dt*1.35);
        if(laserHeat===0)laserHeatTarget=null;
      }
    }

    // ---- Floating origin ----
    for (const ro of renderObjs) ro.o.position.copy(ro.w).sub(pos);
    supercell.draw(pos,camera,elapsed);
    const camW = tmpV3.copy(camera.position).add(pos);
    lunarDiskWeight.value=THREE.MathUtils.smoothstep(camW.distanceToSquared(moon.center)/(moon.r*moon.r),9,36);
    lunarTransmission.value=1;
    if(earthHorizon&&skyProfile&&earthEvent?.solarOffset===undefined){
      lightingGroundDirection.copy(camW).sub(earth.center);
      const cameraAltitude=Math.max(0,lightingGroundDirection.length()-earth.r)*metersPerUnit;
      if(cameraAltitude<skyProfile.top){
        observerToMoon.copy(moon.center).sub(camW).normalize();
        const moonHeight=lightingGroundDirection.normalize().dot(observerToMoon);
        const air=lightingModel.earthAirColumn(moonHeight,cameraAltitude,earth.r*metersPerUnit);
        lunarTransmission.value=Math.exp(-air*.018)*(1-.42*skyFactor);
      }
    }
    updateEarthGlobe(camW);
    scheduleVisibleRelief(camW,elapsed);
    player.visible=!overview||overviewDist<2500;
    if(!player.visible)characterKey.castShadow=false;
    // The overview camera can be in space while the astronaut is on Earth.
    // Fog, the planet's limb and sky extinction all follow the camera.
    let skyBody=nearestP;
    if(overview){
      let closest=Infinity;
      for(const p of planets){
        if(p.isStar||p.destroyed)continue;
        const altitude=camW.distanceTo(p.center)-p.r;
        if(altitude<closest){closest=altitude;skyBody=p;}
      }
    }
    const skyStar=overview?nearestStarTo(camW):illuminationStar;
    const skyEclipse=overview?stellarVisibility(camW,skyStar,skyBody):eclipseVisibility;
    const clearEventView=eventFraming&&earthEvent.id!=='sunset'&&earthEvent.id!=='tornado'&&skyBody===earth;
    const viewSky=planetarySky.update(camera,skyBody,pos,skyStar,elapsed,Math.max(.028,skyEclipse),AU,skyBody===earth&&!!earth.cloudMesh,clearEventView);
    solarCorona.visible=skyBody===earth&&skyStar===sun&&skyEclipse<.065;
    solarCorona.material.opacity=1-THREE.MathUtils.smoothstep(skyEclipse,.012,.065);
    if(fullScaleTerrain)earthFlightGroundStrength.value=skyBody===earth?1-THREE.MathUtils.smoothstep(viewSky.altitude,12000,28000):0;
    const showOrbits=!universeAnnotationsHidden&&!clearEventView&&(!fullScaleTerrain||viewSky.immersion<.72);
    for(const guide of orbitGuides)guide.visible=showOrbits;
    const viewProfile=planetarySky.profile;
    const fogHeight=viewProfile?worldMeters(viewProfile.scale)*.6:0;
    surfaceAtmosphere.update({
      enabled:!!viewProfile&&viewSky.altitude<fogHeight,
      bodyRadius:skyBody.r,altitude:Math.max(0,viewSky.altitude),
      skyFactor:viewSky.skyFactor,daylight:viewSky.daylight,
      twilight:skyBody===earth?window.GodmanPhysicalLighting.earthTwilight(viewSky.sunHeight):0,
      atmosphereColor:viewProfile?viewProfile.tint:0,fadeHeight:fogHeight,earth:skyBody===earth
    });
    const atmoMat=skyBody.atmoMat||null;
    if(lastAtmoMat&&lastAtmoMat!==atmoMat)lastAtmoMat.uniforms.fade.value=1;
    if(atmoMat){
      atmoMat.uniforms.fade.value=1-viewSky.immersion;
      atmoMat.uniforms.starVisibility.value=skyEclipse;
    }
    lastAtmoMat=atmoMat;
    const solarViewing=skyBody===earth&&earthEvent?.solarOffset!==undefined;
    const skyTarget=solarViewing?Math.min(viewSky.starVisibility,skyEclipse<.01?.16:.035):viewSky.starVisibility;
    deepSkyVisibility=damp(deepSkyVisibility,skyTarget,skyTarget>deepSkyVisibility?1.65:5,dt);
    for(const m of starMats){
      if(m.userData.godmanBaseOpacity===undefined)m.userData.godmanBaseOpacity=m.opacity;
      m.opacity=m.userData.godmanBaseOpacity*deepSkyVisibility;
    }
    if(blackhole.lensingMesh){
      renderer.getDrawingBufferSize(blackhole.viewportSize);
      blackhole.viewVector.copy(blackhole.lensingMesh.position).sub(camera.position);
      const viewDepth=blackhole.viewVector.dot(camDir);
      blackhole.projectedCenter.copy(blackhole.lensingMesh.position).project(camera);
      const rsUvY=viewDepth>camera.near
        ? .5*(blackhole.r/viewDepth)/Math.tan(THREE.MathUtils.degToRad(camera.fov*.5))
        : 0;
      const rsUvX=rsUvY/Math.max(camera.aspect,.001);
      blackhole.schwarzschildUv.set(rsUvX,rsUvY);
      const effectNdcX=rsUvX*32;
      const effectNdcY=rsUvY*32;
      blackhole.effectRadiusPx=Math.max(
        rsUvX*blackhole.viewportSize.x,rsUvY*blackhole.viewportSize.y)*16;
      blackhole.passActive=viewDepth>camera.near&&
        rsUvY*blackhole.viewportSize.y>.18&&
        blackhole.projectedCenter.z>-1&&blackhole.projectedCenter.z<1&&
        Math.abs(blackhole.projectedCenter.x)<1+effectNdcX&&
        Math.abs(blackhole.projectedCenter.y)<1+effectNdcY;
      blackhole.lensingMesh.visible=blackhole.passActive;
      blackhole.lensingMaterial.uniforms.viewport.value.copy(blackhole.viewportSize);
      blackhole.lensingMaterial.uniforms.schwarzschildUv.value.copy(blackhole.schwarzschildUv);
      blackhole.lensingMaterial.uniforms.observerDistanceRs.value=Math.max(1.001,
        camW.distanceTo(blackhole.center)/blackhole.r);
      blackhole.lensingMaterial.uniforms.tanHalfFov.value=Math.tan(
        THREE.MathUtils.degToRad(camera.fov*.5));
      blackhole.lensingMaterial.uniforms.lensDepth.value=Math.max(0,Math.min(1,
        Math.log2(Math.max(1,viewDepth+1))/Math.log2(camera.far+1)));
      // Close observers start the integration near the hole and need fewer
      // steps. Tiny distant lenses are cheap in screen area, so they retain
      // enough samples to resolve the critical curve without shimmer.
      blackhole.lensingMaterial.uniforms.traceSteps.value=blackhole.effectRadiusPx>900?94:
        blackhole.effectRadiusPx>360?108:124;
    }
    for (const l of labels) {
      if (l.body) l.w.set(l.body.center.x, l.body.center.y + l.body.r * 1.8, l.body.center.z);
      if(universeAnnotationsHidden||clearEventView){
        if(l.spr)l.spr.visible=false;
        continue;
      }
      const distanceSq=l.w.distanceToSquared(camW);
      // Finder makes distant objects discoverable; labels are kept for nearby
      // bodies and the active target so the sky stays clean and cheap to draw.
      const standingOnBody=l.body&&camW.distanceToSquared(l.body.center)<(l.r*1.08)**2;
      const visible = !standingOnBody&&
        ((target && l.body === target) || distanceSq < (l.r * 2500)**2);
      if (visible) ensureBodyLabel(l);
      if (!l.spr) continue;
      l.spr.visible = visible;
      if(!visible)continue;
      let s = Math.max(l.r * 2.4, Math.sqrt(distanceSq) * 0.022);
      if (target && l.body === target) s *= 2.2;
      l.spr.scale.set(s, s * 0.25, 1);
    }
    for (const g of glows) {
      const solarPreview=earthEvent?.solarOffset!==undefined&&g.body===sun;
      const opacity=solarPreview?0:g.body===illuminationStar?1:deepSkyVisibility;
      g.spr.visible=opacity>0&&!g.body.destroyed;
      if(!g.spr.visible)continue;
      g.spr.material.opacity=opacity;
      const dist = g.w.distanceTo(camW);
      let s = Math.max(g.base, dist * 0.014);
      if (g.pulse && dist < g.base * 6) s *= 1 + Math.sin(elapsed * 1.3) * 0.06;
      g.spr.scale.set(s, s, 1);
    }

    // Readouts need fewer updates than flight physics or the charge animation.
    if(elapsed>=nextHudUpdate){
      nextHudUpdate=elapsed+.067;
      const altP = grounded ? groundPlanet : domBody;
      const alt = Math.max(0, pos.distanceTo(altP.center) - altP.r - PLAYER_FEET);
      setHudText(hudPlanet,(grounded ? '' : '→ ') + altP.name);
      setHudText(hudAlt,'Altitude: ' + fmtDist(alt));
      const localMotion=grounded||distSurf<2e4;
      const displayedFlightSpeed=localMotion?frameScratch.relativeVel.copy(vel).sub(nearestP===airCarry?frameScratch.flightFrameVelocity.set(0,0,0):nearestP.velNow).length():vel.length();
      setHudText(hudSpeed,'Speed: '+(grounded
        ? fmtLocalSpeed(groundSpeedNow+landingSlide.length())
        : (localMotion?fmtLocalSpeed(displayedFlightSpeed):fmtSpeed(displayedFlightSpeed))));
      setHudText(hudGrav,grounded ? '' : flightDynamics.hovering?(flightDynamics.hoverLocked?'HOVER · HOLD SHIFT':'BRAKING · HOLD SHIFT'):'Gravity field: ' + domBody.name);
      const fuelWidth=fuel.toFixed(1)+'%';
      if(fuelBar.style.width!==fuelWidth)fuelBar.style.width=fuelWidth;
      if (target) {
        setHudText(targetBanner,target.name.toUpperCase() + ' — ' +
          fmtDist(Math.max(0,navActive?autopilot.remaining:pos.distanceTo(target.center)-target.r)) +
          (navActive?'  ·  '+autopilot.phase:navigableTarget(target)?'  ·  HOLD SPACE':''));
      }
    }
    if (charging) {
      chargeWrap.style.display = 'block';
      const stage=flightDynamics.jumpStage(charge);
      chargeWrap.setAttribute('aria-valuenow',String(stage));
      chargeWrap.style.setProperty('--charge-color',stage===jumpStages?'#f4dcab':'#d7eee8');
      for(let i=0;i<chargeSegments.length;i++)chargeSegments[i].style.setProperty('--fill',Math.max(0,Math.min(1,charge*jumpStages-i))*100+'%');
    } else {
      chargeWrap.style.display = 'none';
    }

    if(loaderHidden&&!document.hidden)adaptiveQuality.sample(frameDt);
    // Remote galaxies can shed samples under load. The Milky Way's resolved
    // star set stays fixed so its brightness and structure do not flicker.
    deepSkyRenderer.setDensityScale(17.5/Math.max(14,adaptiveQuality.frameEma));
    // Render directly at normal quality. The off-screen bloom target is not
    // multisampled in this Three.js version and produced crawling terrain
    // stipple at ground level; reserve it for the explicit High setting.
    // Very distant point sprites can lose depth precision against a planet at
    // walking scale. Atmospheres hide stars in daylight anyway, so suppress
    // the point layers locally and restore them as soon as the player climbs
    // above the atmosphere or visits an airless body.
    // Atmosphere extinction is continuous; never hard-toggle the star layers.
    for(const layer of starLayers)layer.visible=deepSkyVisibility>.002;
    const panoramaVisible=deepSkyRenderer.update(elapsed,pos,camera,deepSkyVisibility,renderer.getDrawingBufferSize(deepSkyViewport));
    if(milkyWayCredit.hidden===panoramaVisible)milkyWayCredit.hidden=!panoramaVisible;
    if(earth.cloudMesh){
      const orbitalBlend=skyBody===earth?viewSky.orbitalCloudBlend:1;
      earth.cloudMesh.visible=earth.cloudMesh.visible&&!clearEventView&&orbitalBlend>0;
      earth.cloudMesh.material.opacity=.86*orbitalBlend;

    }
    if(earth.nightMesh&&skyBody===earth&&viewSky.altitude<worldSize(2500))earth.nightMesh.visible=false;
    earthTileRotation.makeRotationFromQuaternion(earth.mesh.quaternion).invert();
    earthTilePlanetInverse.value.setFromMatrix4(earthTileRotation);
    if (stylePass) stylePass.uniforms.time.value = elapsed;
    if(!loaderHidden){warmSpaceRendering();prepareWorlds();}
    const tiles=earthSurfaceTiles;
    const localRangeReady=tiles.committedGrid?.radius===tiles.activeRadius&&
      tiles.committedSignature===tiles.pendingSignature&&tiles.committedKeys.size>0;
    const worldsReady=preparedWorlds===fixedWorlds.length&&!pendingPlanetTextures;
    const distantRangeReady=worldsReady&&localRangeReady&&warmTerrainBuffers(tiles);
    const skyReady=skyWarmupFinished&&(!deepSkyRenderer.homeGalaxy.panoramaUrl||deepSkyRenderer.homeGalaxy.panoramaSettled);
    const landingAreaReady=!loaderHidden&&!suitLoading&&skyReady&&localRangeReady&&distantRangeReady&&earthCameraCutaway.value>=0&&
      earthLoadedSurfaceRadius(tmpV.copy(pos).sub(earth.center).normalize()
        .applyQuaternion(tmpQ.copy(earth.mesh.quaternion).invert()))!==null;
    // Warm shaders behind the loading screen without competing with terrain
    // streaming for a full-resolution draw on every animation frame.
    if(!loaderHidden&&!landingAreaReady){
      if(elapsed<nextLoadingDraw)return;
      nextLoadingDraw=elapsed+.15;
      if(earthElevation.ready&&!earthLoadFailed){
        const total=tiles.pendingBuilds.length;
        const fraction=localRangeReady?1:total?tiles.nextBuild/total:0;
        loadBar.style.width=(55+Math.round(15*fraction+20*preparedWorlds/fixedWorlds.length+8*skyWarmupDone/Math.max(1,skyWarmupTotal)))+'%';
        loadText.textContent=!localRangeReady?'Preparing the full terrain range…':
          pendingPlanetTextures?'Loading planetary textures…':!worldsReady?'Preparing planets '+preparedWorlds+' / '+fixedWorlds.length+'…':
          !skyReady?'Preparing stars and galaxies '+skyWarmupDone+' / '+skyWarmupTotal+'…':'Finishing the starting scene…';
      }
    }
    if(blackhole.passActive){
      const effectRadius=blackhole.effectRadiusPx;
      const desiredScale=effectRadius<96?.34:effectRadius<240?.46:effectRadius<540?.58:.62;
      const maxCaptureDimension=1280;
      const captureScale=Math.min(desiredScale,maxCaptureDimension/Math.max(
        blackhole.viewportSize.x,blackhole.viewportSize.y));
      const captureWidth=Math.max(1,Math.round(blackhole.viewportSize.x*captureScale));
      const captureHeight=Math.max(1,Math.round(blackhole.viewportSize.y*captureScale));
      const captureHz=effectRadius>540?24:effectRadius>240?30:24;
      const refreshCapture=!blackhole.captureReady||
        elapsed-blackhole.lastCaptureTime>=1/captureHz||
        blackhole.captureSize.x!==captureWidth||blackhole.captureSize.y!==captureHeight;
      if(refreshCapture){
        if(!blackhole.captureTarget){
          blackhole.captureTarget=new THREE.WebGLRenderTarget(captureWidth,captureHeight,{
            minFilter:THREE.LinearFilter,
            magFilter:THREE.LinearFilter,
            format:THREE.RGBAFormat,
            depthBuffer:true,
            stencilBuffer:false
          });
          blackhole.captureTarget.texture.generateMipmaps=false;
          blackhole.captureTarget.depthTexture=new THREE.DepthTexture(
            captureWidth,captureHeight,THREE.UnsignedIntType);
          blackhole.captureTarget.depthTexture.format=THREE.DepthFormat;
          blackhole.captureTarget.depthTexture.minFilter=THREE.NearestFilter;
          blackhole.captureTarget.depthTexture.magFilter=THREE.NearestFilter;
        }else if(blackhole.captureSize.x!==captureWidth||blackhole.captureSize.y!==captureHeight){
          blackhole.captureTarget.setSize(captureWidth,captureHeight);
        }
        blackhole.captureSize.set(captureWidth,captureHeight);
        blackhole.lensingMesh.visible=false;
        renderer.setRenderTarget(blackhole.captureTarget);
        deepSkyRenderer.starViewport.set(captureWidth,captureHeight);
        renderer.render(scene,camera);
        renderer.setRenderTarget(null);
        deepSkyRenderer.starViewport.copy(deepSkyViewport);
        blackhole.lensingMaterial.uniforms.sceneTexture.value=blackhole.captureTarget.texture;
        blackhole.lensingMaterial.uniforms.sceneDepthTexture.value=blackhole.captureTarget.depthTexture;
        blackhole.lensingMesh.visible=true;
        blackhole.captureReady=true;
        blackhole.lastCaptureTime=elapsed;
      }
    }
    if(profileEnabled)profileRender=performance.now();
    renderer.render(scene, camera);
    if(landingAreaReady){
      // Finish the submitted uploads and the first full frame while the
      // overlay still owns the screen. This barrier runs only at startup.
      renderer.getContext().finish();
      hideLoader();
    }
    if(profileEnabled&&elapsed>5){
      const now=performance.now(),a=profile.frames++? .025:1;
      profile.frameMs+=(frameDt*1000-profile.frameMs)*a;
      profile.cpuMs+=(now-profileStart-profile.cpuMs)*a;
      profile.terrainMs+=(profileTerrain-profile.terrainMs)*a;
      profile.animationMs+=(profileAnimation-profile.animationMs)*a;
      profile.renderMs+=(now-profileRender-profile.renderMs)*a;
      if(profile.frames%60===0)profileOutput.textContent=JSON.stringify(window.gamePerformance(),(key,value)=>typeof value==='number'?Math.round(value*1000)/1000:value,2);
    }
  }
  animate();
})();
