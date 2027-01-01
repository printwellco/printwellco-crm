import assert from 'node:assert';
import { chooseAgent, detectDepartment, agentAssignSettings } from '../api/_lead.js';
const A=(name,department='General',weight=1,daily_cap=0)=>({name,department,weight,daily_cap});
// equal split 10 leads / 3 agents
let counts={};const agents=[A('a'),A('b'),A('c')];
for(let i=0;i<10;i++){const n=chooseAgent(agents,counts,'General');counts[n]=(counts[n]||0)+1;}
assert.deepEqual(Object.values(counts).sort(),[3,3,4]);
// 50 equal
counts={};for(let i=0;i<50;i++){const n=chooseAgent(agents,counts,'General');counts[n]=(counts[n]||0)+1;}
assert.deepEqual(Object.values(counts).sort((x,y)=>x-y),[16,17,17]);
// priority weight 3 vs 1,1 -> 15 of 25
counts={};const w=[A('big','General',3),A('x'),A('y')];
for(let i=0;i<25;i++){const n=chooseAgent(w,counts,'General');counts[n]=(counts[n]||0)+1;}
assert.equal(counts.big,15);assert.equal(counts.x,5);assert.equal(counts.y,5);
// department first
assert.equal(chooseAgent([A('gen'),A('hood','Hoodies')],{hood:9},'Hoodies'),'hood');
// daily cap respected, all capped -> unassigned
assert.equal(chooseAgent([A('a','General',1,2),A('b')],{a:2},'General'),'b');
assert.equal(chooseAgent([A('a','General',1,2)],{a:2},'General'),'');
assert.equal(chooseAgent([],'General'),'');
assert.equal(detectDepartment('Local Staff Hoodies lead'),'Hoodies');
assert.equal(detectDepartment('need T-shirts'),'T-shirts');
assert.deepEqual(agentAssignSettings({rights:{assign:{department:'Hoodies',weight:2,daily_cap:15}}}),{department:'Hoodies',weight:2,daily_cap:15});
console.log('assignment tests PASS');
assert.deepEqual(agentAssignSettings({rights:JSON.stringify({add_lead:true,assign:{department:'Hoodies',weight:3,daily_cap:15}})}),{department:'Hoodies',weight:3,daily_cap:15});
console.log('string-rights PASS');
