import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, Eye, FileSpreadsheet, FileText, LoaderCircle, X } from 'lucide-react';
import { apiFetch, OS_MODE } from './api';
import { brand } from './brand';
import Modal from './Modal';
import './DocumentActions.css';
import { useInventoryCapabilities } from './inventoryCapabilities';

export function previewDocumentUrl(pdfUrl) {
  return `${pdfUrl}${pdfUrl.includes('?') ? '&' : '?'}preview=true`;
}

function PdfPreviewDialog({ title, pdfUrl, csvUrl, onClose }) {
  const headingId = useId();
  const [objectUrl, setObjectUrl] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let generatedUrl = '';
    setObjectUrl('');
    setError('');
    apiFetch(previewDocumentUrl(pdfUrl), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(typeof body?.detail === 'string' ? body.detail : 'The PDF preview could not be loaded.');
        }
        const blob = await response.blob();
        if (!active) return;
        generatedUrl = URL.createObjectURL(blob);
        setObjectUrl(generatedUrl);
      })
      .catch((requestError) => {
        if (active && !controller.signal.aborted) setError(requestError.message || 'The PDF preview could not be loaded.');
      });
    return () => {
      active = false;
      controller.abort();
      if (generatedUrl) URL.revokeObjectURL(generatedUrl);
    };
  }, [pdfUrl]);

  return createPortal(
    <Modal className="document-preview-backdrop" ariaLabelledby={headingId} onClose={onClose}>
      <section className="document-preview-dialog">
        <header className="document-preview-header">
          <div>
            <span>Document record / live preview</span>
            <h2 id={headingId}>{title}</h2>
            <p>Review the complete PDF without leaving {OS_MODE ? 'OpenTin OS' : brand.productName}.</p>
          </div>
          <div className="document-preview-header-actions">
            <a href={pdfUrl}><Download size={16} aria-hidden="true" />PDF</a>
            {csvUrl && <a href={csvUrl}><FileSpreadsheet size={16} aria-hidden="true" />CSV</a>}
            <button aria-label="Close document preview" onClick={onClose} type="button"><X size={20} aria-hidden="true" /></button>
          </div>
        </header>
        <div aria-busy={!objectUrl && !error} className="document-preview-canvas">
          {!objectUrl && !error && <div className="document-preview-loading" role="status"><LoaderCircle aria-hidden="true" />Preparing PDF preview…</div>}
          {error && <div className="document-preview-error" role="alert"><FileText aria-hidden="true" /><strong>Preview unavailable</strong><span>{error}</span><a href={pdfUrl}>Download the PDF instead</a></div>}
          {objectUrl && <iframe src={objectUrl} title={`${title} PDF preview`} />}
        </div>
      </section>
    </Modal>,
    document.body,
  );
}

export default function DocumentActions({ title, pdfUrl, csvUrl, compact = false }) {
  const capabilities = useInventoryCapabilities();
  const [previewOpen, setPreviewOpen] = useState(false);
  if (!capabilities.inventoryFinanceRead || !capabilities.inventoryExport) return null;
  return (
    <>
      <div className={`document-actions${compact ? ' compact' : ''}`} onClick={(event) => event.stopPropagation()}>
        <button aria-haspopup="dialog" className="document-preview-trigger" onClick={() => setPreviewOpen(true)} type="button"><Eye size={16} aria-hidden="true" />Preview</button>
        <a href={pdfUrl}><Download size={16} aria-hidden="true" />PDF</a>
        {csvUrl && <a href={csvUrl}><FileSpreadsheet size={16} aria-hidden="true" />CSV</a>}
      </div>
      {previewOpen && <PdfPreviewDialog csvUrl={csvUrl} onClose={() => setPreviewOpen(false)} pdfUrl={pdfUrl} title={title} />}
    </>
  );
}
