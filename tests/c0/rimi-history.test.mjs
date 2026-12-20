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

test('Korean particles after bold punctuation preserve emphasis and code', () => {
  const answer = '실제로 **전체 인구의 6.43%에 불과한 화호족이 정치계에서는 약 15%**를 차지해요. **“욕하고 보니 화호”**라는 말. `**15%**를` \\*\\*15%\\*\\*를';
  const html = renderToStaticMarkup(createElement(RimiMessage,{turn:{question:'질문',answer}}));
  assert.match(html, /<strong>전체 인구의 6.43%에 불과한 화호족이 정치계에서는 약 15%<\/strong>를/);
  assert.match(html, /<strong>“욕하고 보니 화호”<\/strong>라는/);
  assert.match(html, /<code>\*\*15%\*\*를<\/code>/);
  assert.equal(html.match(/<strong>/g)?.length,2);
});
