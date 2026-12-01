import { useLayoutEffect, useRef } from 'react';
import { OS_MODE } from './api';
import './Modal.css';

export default function Modal({ children, onClose, className = '', ariaLabel, ariaLabelledby, ariaDescribedby }) {
  const ref = useRef(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const dialog = ref.current;
    dialog.showModal();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return <dialog ref={ref} className={`opentin-modal ${OS_MODE ? 'opentin-os ' : ''}${className}`} aria-label={ariaLabel} aria-labelledby={ariaLabelledby} aria-describedby={ariaDescribedby}
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); close.current(); }}
    onMouseDown={(event) => { if (event.target === event.currentTarget) { event.stopPropagation(); close.current(); } }}>
    {children}
  </dialog>;
}
