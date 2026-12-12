import{a as c}from"./chunk-O4R2JPQS.js";import{a as l}from"./chunk-WXJFOIZA.js";var p;function g(t,n,e){p={project:t,pane:n,prompt:e}}function y(t,n){if(p?.project!==t||p.pane!==n)return"";let e=p.prompt;return p=void 0,e}function d(t,n="Start a conversation"){let e=c("section","","starter-cards");e.append(c("h2",n));for(let[r,s]of[["folder","Summarize this project's current research goals"],["layers","Review recent experiments and conclusions"],["play","List currently running tasks"]]){let o=c("button"),i=c("span"),a=c("span");l(i,r),l(a,"next"),o.append(i,c("span",s),a),o.onclick=()=>t(s),e.append(o)}return e}function f(t){return!!(t.text||t.quote||t.citations?.length||t.files?.length||t.pending)}function S(){for(let t=localStorage.length-1;t>=0;t--){let n=localStorage.key(t);if(/^rpi-live-pane-[\da-f-]{36}$/i.test(n))try{let e=JSON.parse(localStorage.getItem(n));e.projects&&e.drafts&&Object.values(e.drafts).every(r=>!f(r))&&localStorage.removeItem(n)}catch{}}}function k(t,n){return t?.length?t.map(({source:r,key:s,text:o,comment:i})=>["[Citation "+JSON.stringify([r,s])+"]",...o.split(`
`).map(a=>"> "+a),...i?i.split(`
`).map(a=>"| "+a):[]].join(`
`)).join(`
`)+`
[End citations]
`+n:n}function j(t){let n=[];if(t.startsWith("[Citation ")){let r=t.split(`
`),s=0;for(;r[s]?.startsWith("[Citation ")&&r[s].endsWith("]");){let o;try{o=JSON.parse(r[s++].slice(10,-1))}catch{break}if(!Array.isArray(o)||o.length!==2||!o.every(u=>typeof u=="string"))break;let i=[],a=[];for(;r[s]?.startsWith("> ");)i.push(r[s++].slice(2));for(;r[s]?.startsWith("| ");)a.push(r[s++].slice(2));if(!i.length)break;if(n.push({source:o[0],key:o[1],text:i.join(`
`),comment:a.join(`
`)}),r[s]==="[End citations]")return{citations:n,text:r.slice(s+1).join(`
`)}}}let e=t.match(/^\[Quote (.+?) · ([^\n]+)\]\n([\s\S]*?)\n\[End quote\]\n\n([\s\S]*)$/)||t.match(/^〔引用 (.+?) · ([^\n]+)〕\n([\s\S]*?)\n〔引用结束〕\n\n([\s\S]*)$/);return e?{citations:[{source:e[1],key:e[2],text:e[3],comment:""}],text:e[4]}:{citations:[],text:t}}export{g as a,y as b,d as c,f as d,S as e,k as f,j as g};
