import{a as c}from"./chunk-UEAQO4HW.js";import{a as u}from"./chunk-5HOKRH5F.js";var p;function y(t,s,n){p={project:t,pane:s,prompt:n}}function d(t,s){if(p?.project!==t||p.pane!==s)return"";let n=p.prompt;return p=void 0,n}var f=[["folder","Summarize this project's current research goals"],["layers","Review recent experiments and conclusions"],["play","List currently running tasks"]];function S(t,s="Start a conversation",n=f){let e=c("section","","starter-cards");e.append(c("h2",s));for(let[r,o]of n){let i=c("button"),a=c("span"),l=c("span");u(a,r),u(l,"next"),i.append(a,c("span",o),l),i.onclick=()=>t(o),e.append(i)}return e}function h(t){return!!(t.text||t.quote||t.citations?.length||t.files?.length||t.pending)}function k(){for(let t=localStorage.length-1;t>=0;t--){let s=localStorage.key(t);if(/^rpi-live-pane-[\da-f-]{36}$/i.test(s))try{let n=JSON.parse(localStorage.getItem(s));n.projects&&n.drafts&&Object.values(n.drafts).every(e=>!h(e))&&localStorage.removeItem(s)}catch{}}}function j(t,s){return t?.length?t.map(({source:e,key:r,text:o,comment:i})=>["[Citation "+JSON.stringify([e,r])+"]",...o.split(`
`).map(a=>"> "+a),...i?i.split(`
`).map(a=>"| "+a):[]].join(`
`)).join(`
`)+`
[End citations]
`+s:s}function b(t){let s=[];if(t.startsWith("[Citation ")){let e=t.split(`
`),r=0;for(;e[r]?.startsWith("[Citation ")&&e[r].endsWith("]");){let o;try{o=JSON.parse(e[r++].slice(10,-1))}catch{break}if(!Array.isArray(o)||o.length!==2||!o.every(l=>typeof l=="string"))break;let i=[],a=[];for(;e[r]?.startsWith("> ");)i.push(e[r++].slice(2));for(;e[r]?.startsWith("| ");)a.push(e[r++].slice(2));if(!i.length)break;if(s.push({source:o[0],key:o[1],text:i.join(`
`),comment:a.join(`
`)}),e[r]==="[End citations]")return{citations:s,text:e.slice(r+1).join(`
`)}}}let n=t.match(/^\[Quote (.+?) · ([^\n]+)\]\n([\s\S]*?)\n\[End quote\]\n\n([\s\S]*)$/)||t.match(/^〔引用 (.+?) · ([^\n]+)〕\n([\s\S]*?)\n〔引用结束〕\n\n([\s\S]*)$/);return n?{citations:[{source:n[1],key:n[2],text:n[3],comment:""}],text:n[4]}:{citations:[],text:t}}export{y as a,d as b,S as c,h as d,k as e,j as f,b as g};
