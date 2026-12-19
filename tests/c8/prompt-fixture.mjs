import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { PromptCards, companionStyles } from '@companion/core/react';

const style = document.createElement('style'); style.textContent = companionStyles; document.head.append(style);
const root = createRoot(document.getElementById('root'));
window.answers = [];
window.attempts = [];
window.replies = [];
window.showPrompts = (prompts) => root.render(h(PromptCards, { prompts, onAnswer: async (id, answer) => {
  window.attempts.push({ id, answer });
  const reply = await window.verifyPromptAnswer?.(id, answer);
  if (reply !== undefined) window.replies.push(reply);
  window.answers.push({ id, answer });
} }));
