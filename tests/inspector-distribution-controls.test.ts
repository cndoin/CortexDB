import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distributionLevel, distributionMove } from '../app/activity-distribution-panel.js';

test('distribution uses a fixed discrete count scale, including explicit zero',()=>{
  const levels=[0,1,2,3,4,5,9,10,24,25,99,100,249,250,10_000].map(distributionLevel);
  assert.deepEqual(levels,[0,1,2,2,2,3,3,4,4,5,5,6,6,7,7]);
});

test('roving grid navigation clamps arrow keys and supports row/grid Home and End',()=>{
  const p={row:2,col:8};
  for(const [k,expected] of Object.entries({ArrowLeft:{row:2,col:7},ArrowRight:{row:2,col:9},ArrowUp:{row:1,col:8},ArrowDown:{row:3,col:8},Home:{row:2,col:0},End:{row:2,col:29}})){
    assert.deepEqual(distributionMove(p,k,7,30),expected);
  }
  assert.deepEqual(distributionMove({row:0,col:0},'ArrowLeft',7,7),{row:0,col:0});
  assert.deepEqual(distributionMove({row:0,col:0},'ArrowUp',7,7),{row:0,col:0});
  assert.deepEqual(distributionMove({row:6,col:6},'ArrowRight',7,7),{row:6,col:6});
  assert.deepEqual(distributionMove({row:6,col:6},'ArrowDown',7,7),{row:6,col:6});
  assert.deepEqual(distributionMove(p,'Home',7,30,true),{row:0,col:0});
  assert.deepEqual(distributionMove(p,'End',7,30,true),{row:6,col:29});
  assert.equal(distributionMove(p,'Tab',7,30),null);
});
