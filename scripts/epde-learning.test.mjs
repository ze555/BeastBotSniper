import test from 'node:test';
import assert from 'node:assert/strict';
import {marketContext,learnDecision} from './epde-learning.mjs';
const day=86400000,now=100*day,key='LONG:BULL_EXPANSION:UP';
const sample=Array.from({length:60},(_,i)=>({symbol:'BTC',openedAt:(20+i)*day,closedAt:(20+i)*day+1000,learningContext:key,fundingPending:false,pnl:-5,initialRiskCash:10}));
test('market context and chronological defensive policy',()=>{assert.equal(marketContext({btc:.002,eth:.003},{side:1,kind:'BULL_EXPANSION'}),key);assert.equal(learnDecision(sample,key,now).riskMultiplier,.5);assert.equal(learnDecision(sample.slice(0,20),key,now).riskMultiplier,1);assert.equal(learnDecision(sample.map(t=>({...t,pnl:5})),key,now).riskMultiplier,1);assert.equal(learnDecision(sample.map((t,i)=>({...t,pnl:i>=42?5:-5})),key,now).riskMultiplier,1);assert.equal(learnDecision(sample.map(t=>({...t,fundingPending:true})),key,now).riskMultiplier,1);assert.equal(learnDecision(sample,key,30*day).riskMultiplier,1);assert.equal(learnDecision(sample.concat(sample),key,now).train,42);});
