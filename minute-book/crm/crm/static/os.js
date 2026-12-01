(() => {
  const rail=document.querySelector('#crm-sidebar'),menu=document.querySelector('.crm-menu'),frame=document.querySelector('.crm-frame');
  let backdrop,lastFocus,dirty=false;
  function close(){rail.classList.remove('is-open');rail.removeAttribute('role');rail.removeAttribute('aria-modal');frame.inert=false;menu.setAttribute('aria-expanded','false');backdrop?.remove();document.body.style.overflow='';lastFocus?.focus();}
  menu.addEventListener('click',()=>{
    lastFocus=document.activeElement;rail.classList.add('is-open');rail.setAttribute('role','dialog');rail.setAttribute('aria-modal','true');rail.setAttribute('aria-label','CRM navigation');
    frame.inert=true;menu.setAttribute('aria-expanded','true');document.body.style.overflow='hidden';
    backdrop=document.createElement('button');backdrop.className='crm-backdrop';backdrop.setAttribute('aria-label','Close CRM navigation');backdrop.addEventListener('click',close);document.body.append(backdrop);rail.querySelector('a').focus();
  });
  document.querySelector('.crm-close').addEventListener('click',close);
  document.addEventListener('keydown',event=>{
    if(!rail.classList.contains('is-open'))return;
    if(event.key==='Escape'){event.preventDefault();close();}
    if(event.key==='Tab'){
      const nodes=[...rail.querySelectorAll('a,button')].filter(node=>!node.disabled&&node.offsetParent!==null),first=nodes[0],last=nodes.at(-1);
      if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
      else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
    }
  });
  for(const form of document.querySelectorAll('form')){
    const blocked=/\/(send|enroll|toggle)$/.test(new URL(form.action,location.href).pathname);
    if(blocked){form.dataset.disabled='true';for(const input of form.querySelectorAll('input,select,textarea,button'))input.disabled=true;}
    if(form.method.toLowerCase()==='post'&&!blocked){
      form.addEventListener('input',()=>{dirty=true;});form.addEventListener('change',()=>{dirty=true;});
      form.addEventListener('submit',event=>{if(event.defaultPrevented)return;dirty=false;});
    }
  }
  window.addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue='';}});
  document.querySelector('[data-os-logout]').addEventListener('click',async event=>{
    if((dirty||window.CRM.hasUnsavedChanges?.())&&!confirm('Discard unsaved CRM changes and sign out?'))return;
    const button=event.currentTarget;button.disabled=true;
    try{
      const response=await fetch('/api/auth/logout',{method:'POST',credentials:'same-origin',headers:{'X-Minute-Book':'1','Content-Type':'application/json'},body:'{}'});
      if(!response.ok&&response.status!==401)throw Error();const data=response.ok?await response.json():{};
      const url=data.signOutUrl?new URL(data.signOutUrl,location.origin):new URL('/',location.origin);
      if(url.username||url.password||!(url.protocol==='https:'||(url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname))))throw Error();
      dirty=false;window.CRM.discardUnsavedChanges?.();location.assign(url.href);
    }catch{button.disabled=false;const error=document.querySelector('[data-logout-error]');error.hidden=false;error.textContent='Could not sign out. Please retry.';}
  });
})();
