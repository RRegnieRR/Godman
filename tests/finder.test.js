'use strict';
const assert=require('node:assert/strict');
const vm=require('node:vm');
const source=require('node:fs').readFileSync(require.resolve('../src/game.js'),'utf8');
const context=vm.createContext({bodyKind:p=>p.kind,exoplanetLandscape:{}});
vm.runInContext(source.slice(source.indexOf('  const finderNames='),source.indexOf('  function renderFinder(')),context);
const moon={name:'Moon',kind:'MOON'},europa={name:'Europa',kind:'MOON'};
const score=(p,q)=>context.finderScore(p,context.normalizeFinderText(q));
for(const query of ['Moon','MOON','moo',' Luna '])assert.ok(score(moon,query)<score(europa,query));
assert.equal(score({name:'Sagittarius A*',searchAliases:['Sgr A*']},'sgr a*'),1);
assert.equal(score({name:'Jupiter'},'Júpiter'),0);
assert.equal(score({name:'MW-00000042',proceduralStarId:42},'MW 42'),1);
for(const query of ['Milky Way 42','MW42','00000042','Milky Way-00000042']){
 assert.ok(score({name:'MW-00000042',proceduralStarId:42},query)<=1,query);
}
