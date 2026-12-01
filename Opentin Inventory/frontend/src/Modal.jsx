import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { usePendingWorkflow } from '@opentin-os-ui/usePendingWorkflow.js';
import { OS_MODE } from './api';
import './Modal.css';

export default function Modal({ children, onClose, className = '', ariaLabel, ariaLabelledby, ariaDescribedby, pending = false }) {
  const ref = useRef(null);
  const close = useRef(onClose);
  const opener = useRef(document.activeElement);
  close.current = onClose;
  usePendingWorkflow(ref, OS_MODE && pending);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (OS_MODE) {
      dialog.scrollIntoView({ block: 'start' });
      (dialog.querySelector('input:not([disabled]),button:not([disabled])') || dialog).focus({ preventScroll: true });
    } else dialog.showModal();
    return () => {
      if (!OS_MODE) dialog.close();
      if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus();
    };
  }, []);
  const panel = <dialog ref={ref} open={OS_MODE || undefined} aria-busy={pending} aria-modal={OS_MODE ? 'false' : undefined} className={`opentin-modal ${OS_MODE ? 'opentin-os workflow-panel ' : ''}${className}`} aria-label={ariaLabel} aria-labelledby={ariaLabelledby} aria-describedby={ariaDescribedby}
    onKeyDown={(event) => { if (OS_MODE && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!pending) close.current(); } }}
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); if (!pending) close.current(); }}
    onMouseDown={(event) => { if (!OS_MODE && !pending && event.target === event.currentTarget) { event.stopPropagation(); close.current(); } }}>
    {children}
  </dialog>;
  return OS_MODE ? createPortal(panel, document.getElementById('inventory-workflow-panel') || document.body) : panel;
}
