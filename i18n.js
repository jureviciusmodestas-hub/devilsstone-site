/* Devil's Stone — bendras svetainės kalbos aptikimas (LT/EN) pagal lankytojo IP šalį.
   Naudojimas puslapyje:
     <script src="i18n.js"></script>
     <script>
       function applyLang(l){ ... pritaikyti l ('lt' arba 'en') ... }
       SiteI18n.init(applyLang);
     </script>
*/
(function(){
  function getStored(){try{return localStorage.getItem('site_lang');}catch(e){return null;}}
  function setStored(l){try{localStorage.setItem('site_lang',l);}catch(e){}}

  function fallbackLang(){
    try{
      var l=(navigator.language||navigator.userLanguage||'en').toLowerCase();
      return l.indexOf('lt')===0?'lt':'en';
    }catch(e){return 'en';}
  }

  function geoDetect(cb){
    var done=false;
    var timer=setTimeout(function(){
      if(done)return;done=true;cb(fallbackLang());
    },2500);
    try{
      fetch('https://get.geojs.io/v1/ip/geo.json',{cache:'no-store'}).then(function(r){return r.json();}).then(function(d){
        if(done)return;done=true;clearTimeout(timer);
        var cc=d&&(d.country_code||d.country_code2)||'';
        cb(String(cc).toUpperCase()==='LT'?'lt':'en');
      }).catch(function(){
        if(done)return;done=true;clearTimeout(timer);cb(fallbackLang());
      });
    }catch(e){
      if(done)return;done=true;clearTimeout(timer);cb(fallbackLang());
    }
  }

  window.SiteI18n={
    /* apply(lang) iškviečiama su 'lt' arba 'en', kai tik kalba žinoma (iš localStorage arba IP). */
    init:function(apply){
      var stored=getStored();
      if(stored==='lt'||stored==='en'){apply(stored);return;}
      geoDetect(function(l){apply(l);});
    },
    setLang:function(l,apply){setStored(l);apply(l);},
    getStored:getStored
  };
})();
