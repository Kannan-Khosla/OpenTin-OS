import { useLayoutEffect } from 'react';

export function hasPendingWorkflow() {
  return Boolean(document.querySelector('dialog.workflow-panel[aria-busy="true"]'));
}

export function usePendingWorkflow(ref, pending) {
  useLayoutEffect(() => {
    if (!pending) return;
    const background = [];
    for (let active = ref.current; active && active !== document.body; active = active.parentElement) {
      for (const sibling of active.parentElement.children) {
        if (sibling === active || sibling.inert) continue;
        sibling.inert = true;
        background.push(sibling);
      }
    }
    const beforeUnload = event => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      for (const element of background) element.inert = false;
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [ref, pending]);
}
