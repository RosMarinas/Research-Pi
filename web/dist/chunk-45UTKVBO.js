function o(r,u){let f=[],t=[],e="",n=!1,i=r.replace(/^\uFEFF/,"");for(let l=0;l<i.length;l++){let s=i[l];if(n){s==='"'&&i[l+1]==='"'?(e+='"',l++):s==='"'?n=!1:e+=s;continue}s==='"'&&!e?n=!0:s===u?(t.push(e),e=""):s===`
`||s==="\r"?(s==="\r"&&i[l+1]===`
`&&l++,t.push(e),f.push(t),t=[],e=""):e+=s}return(e||t.length)&&(t.push(e),f.push(t)),f}export{o as a};
