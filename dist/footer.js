'use strict';
document.querySelectorAll('.site-footer').forEach(footer=>{
  const details=footer.querySelector('.footer-business');
  const toggle=footer.querySelector('.footer-business-toggle');
  const summary=details&&details.querySelector('summary');
  if(!details||!toggle||!summary||details.dataset.footerBusinessReady==='true')return;
  const motionPreference=typeof window.matchMedia==='function'?window.matchMedia('(prefers-reduced-motion: reduce)'):null;
  let animation=null;
  let wasOpen=details.open;
  const stopMotion=()=>{
    const current=animation;animation=null;
    if(current){try{current.cancel();}catch{}}
  };
  const playMotion=()=>{
    stopMotion();
    if(motionPreference?.matches||typeof details.animate!=='function')return;
    try{
      const current=details.animate([{opacity:0,transform:'translateY(-6px)'},{opacity:1,transform:'translateY(0)'}],{duration:220,easing:'cubic-bezier(.22,1,.36,1)'});
      animation=current;
      Promise.resolve(current.finished).then(()=>{if(animation===current)animation=null;},()=>{if(animation===current)animation=null;});
    }catch{stopMotion();}
  };
  const sync=()=>{
    toggle.setAttribute('aria-expanded',String(details.open));
    if(details.open!==wasOpen){wasOpen=details.open;if(wasOpen)playMotion();else stopMotion();}
  };
  toggle.addEventListener('click',()=>{details.open=!details.open;sync();});
  details.addEventListener('toggle',sync);
  footer.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&details.open){event.preventDefault();details.open=false;sync();toggle.focus();}
  });
  motionPreference?.addEventListener?.('change',()=>{if(motionPreference.matches)stopMotion();});
  window.addEventListener('pagehide',stopMotion);
  sync();
  details.dataset.footerBusinessReady='true';
  summary.hidden=true;
  toggle.hidden=false;
});
