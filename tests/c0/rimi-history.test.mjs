import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {RimiMessage, RimiPending} from '../../packages/core/dist/react/index.js';

test('show the edition notice after the answer only for historical turns',()=>{
  const render = historical => renderToStaticMarkup(createElement(RimiMessage, {
    turn:{question:'질문', answer:'기존 답변', historical},
  }));
  const historic = render(true);
  assert.match(historic,/기존 답변[\s\S]*wr-historical/);
  assert.doesNotMatch(render(false),/wr-historical/);
});
test('pending pill names the activity',()=>{
  assert.match(renderToStaticMarkup(createElement(RimiPending,{search:false,question:'안녕'})),/생각 중/);
});
