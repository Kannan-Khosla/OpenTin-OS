// Shared session, local draft guards and the mobile navigation drawer.
(() => {
  const sidebar=document.getElementById('analytics-sidebar'),frame=document.querySelector('.frame');
  const toggle=document.querySelector('[data-analytics-menu]'),close=document.querySelector('[data-analytics-close]');
  let dirty=false;
  const search=document.querySelector('[data-analytics-search]'),quick=document.getElementById('quick'),tools=document.querySelector('.topbar-tools');
  function searchOpen(open){tools.classList.toggle('is-search-open',open);search.setAttribute('aria-expanded',String(open));if(open)quick.focus();}
  search.addEventListener('click',()=>searchOpen(search.getAttribute('aria-expanded')!=='true'));
  document.addEventListener('keydown',event=>{
    if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){event.preventDefault();searchOpen(true);quick.select();}
    if(event.key==='Escape'&&tools.classList.contains('is-search-open')){searchOpen(false);search.focus();}
  });
  function leave(){
    if(dirty&&!window.confirm('Leave this page? Unsaved changes will be lost.'))return false;
    dirty=false;return true;
  }
  function closeMenu(restore=true){
    sidebar.classList.remove('is-open');sidebar.removeAttribute('role');sidebar.removeAttribute('aria-modal');
    frame.inert=false;toggle.setAttribute('aria-expanded','false');document.body.style.overflow='';
    if(restore)toggle.focus();
  }
  toggle.addEventListener('click',()=>{
    sidebar.classList.add('is-open');sidebar.setAttribute('role','dialog');sidebar.setAttribute('aria-modal','true');
    sidebar.setAttribute('aria-label','Analytics navigation');frame.inert=true;
    toggle.setAttribute('aria-expanded','true');document.body.style.overflow='hidden';close.focus();
  });
  close.addEventListener('click',()=>closeMenu());
  document.addEventListener('keydown',event=>{
    if(!sidebar.classList.contains('is-open'))return;
    if(event.key==='Escape'){event.preventDefault();closeMenu();}
    if(event.key==='Tab'){
      const items=[...sidebar.querySelectorAll('a[href],button:not([disabled])')].filter(item=>item.getClientRects().length);
      const first=items[0],last=items.at(-1);
      if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
      else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
    }
  });
  document.addEventListener('click',event=>{
    if(sidebar.classList.contains('is-open')&&!sidebar.contains(event.target)&&!toggle.contains(event.target))closeMenu();
  });
  window.matchMedia('(max-width:980px)').addEventListener('change',()=>closeMenu(false));
  const remote=new Set(['test','push','send','sync','enable']);
  document.querySelectorAll('button[name=action]').forEach(button=>{
    if(remote.has(button.value.split(':')[0])){button.disabled=true;button.title='External publishing and sending are disabled.';}
  });
  const manage=document.body.dataset.canManage==='true';
  document.querySelectorAll('form').forEach(form=>{
    if(new URL(form.action,location.href).pathname==='/analytics/view')return;
    if(!manage){
      form.querySelectorAll('input,select,textarea,button').forEach(input=>input.disabled=true);
      form.setAttribute('aria-label','Read-only; an owner manages drafts');return;
    }
    form.addEventListener('input',()=>{dirty=true;});form.addEventListener('change',()=>{dirty=true;});
    form.addEventListener('submit',event=>{
      if(event.defaultPrevented)return;
      if(form.dataset.submitting==='true'){event.preventDefault();return;}
      form.dataset.submitting='true';dirty=false;
    });
  });
  document.querySelectorAll('a[href]').forEach(link=>link.addEventListener('click',event=>{
    if(link.target==='_blank'||link.getAttribute('href').startsWith('#'))return;
    if(!leave())event.preventDefault();
  }));
  window.addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue='';}});
  document.querySelector('[data-os-logout]').addEventListener('click',async event=>{
    if(!leave())return;
    const button=event.currentTarget;button.disabled=true;
    try{
      const response=await fetch('/api/auth/logout',{method:'POST',headers:{'Content-Type':'application/json','X-Minute-Book':'1'},body:'{}'});
      if(!response.ok&&response.status!==401)throw Error('Sign-out failed');
      const value=response.ok?await response.json():{};
      const url=value.signOutUrl?new URL(value.signOutUrl,location.origin):new URL('/',location.origin);
      if(url.username||url.password||!(url.protocol==='https:'||(url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname))))throw Error('Invalid sign-out destination');
      location.assign(url.href);
    }catch{
      button.disabled=false;
      const error=document.querySelector('[data-logout-error]');error.hidden=false;error.textContent='Unable to sign out. Please retry.';
    }
  });
})();
