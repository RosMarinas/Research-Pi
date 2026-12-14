function p(u,h,r=1/0){let i=[];if(r<=0)return i;let n=[],e="",s=!1,f=u.replace(/^\uFEFF/,"");for(let l=0;l<f.length;l++){let t=f[l];if(s){t==='"'&&f[l+1]==='"'?(e+='"',l++):t==='"'?s=!1:e+=t;continue}if(t==='"'&&!e)s=!0;else if(t===h)n.push(e),e="";else if(t===`
`||t==="\r"){if(t==="\r"&&f[l+1]===`
`&&l++,n.push(e),i.push(n),i.length>=r)return i;n=[],e=""}else e+=t}return(e||n.length)&&i.length<r&&(n.push(e),i.push(n)),i}export{p as a};
