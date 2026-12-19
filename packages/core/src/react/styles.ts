/** 소비자는 스타일을 한 번 삽입한다. 앱의 전역 스타일과 분리한다. */
export const companionStyles = `
.companion{font-family:system-ui,sans-serif;color:#172b38;background:#fff;max-width:1120px;margin:auto;padding:20px;line-height:1.6;overflow-wrap:anywhere}
.companion *{box-sizing:border-box;min-width:0}
.companion h1,.companion h2,.companion h3{line-height:1.3}
.companion button{font:inherit;padding:9px 16px;margin:5px 8px 5px 0;border:1px solid #718594;border-radius:8px;background:#eef4f7;color:#172b38;cursor:pointer}
.companion button:disabled{opacity:.55;cursor:default}
.companion button:focus-visible,.companion textarea:focus-visible,.companion summary:focus-visible,.companion input:focus-visible{outline:3px solid #1479ad;outline-offset:3px}
.companion textarea{display:block;width:100%;min-height:100px;font:inherit;padding:12px;border:1px solid #718594;border-radius:8px}
.companion-messages{list-style:none;padding:0}
.companion li{margin-bottom:16px}
.companion-messages>li{background:#f1f5f7;padding:16px;border-radius:10px}
.companion-text,.companion pre{white-space:pre-wrap;overflow-wrap:anywhere}
.companion details{border-top:1px solid #b5c4cd;padding:8px 0}
.companion dd{margin-left:12px}
.companion-compare{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.companion-compare>section{border:1px solid #b5c4cd;border-radius:10px;padding:16px}
.companion pre{font:inherit}
.companion-prompt{border:2px solid #1479ad;border-radius:10px;padding:16px;margin-bottom:16px}
.companion-prompt h2{font-size:1.05rem;margin:0 0 8px}
.companion-prompt p{margin:6px 0}
.companion .companion-prompt pre{font-family:ui-monospace,Consolas,monospace;font-size:.9rem;background:#f1f5f7;padding:12px;border-radius:8px;max-height:320px;overflow:auto;margin:8px 0}
.companion-prompt .companion-warning{color:#8a3b00}
.companion-form-field{display:grid;gap:4px;margin:12px 0;font:inherit}
.companion-form-field input,.companion-form-field select{width:100%;font:inherit;padding:8px;border:1px solid #718594;border-radius:8px;background:#fff;color:inherit}
.companion-prompt fieldset{border:0;padding:0;margin:0 0 12px}
.companion-prompt legend{font-weight:600;padding:0}
.companion-option{display:flex;gap:8px;align-items:center;margin:6px 0}
.companion-option input[type=text],.companion-option input[type=password]{flex:1;font:inherit;padding:8px;border:1px solid #718594;border-radius:8px}
@media(max-width:600px){.companion{padding:12px}.companion-compare{grid-template-columns:1fr}.companion-actions{display:flex;flex-wrap:wrap}}
`;
