import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DocumentActions, { previewDocumentUrl } from './DocumentActions';
import { READ_TIMEOUT_MS } from './api';
import { InventoryCapabilities } from './inventoryCapabilities';

describe('DocumentActions', () => {
  it.each([[false, true], [true, false], [false, false]])('requires both finance and export for PDF artifacts (%s, %s)', (inventoryFinanceRead, inventoryExport) => {
    vi.stubGlobal('fetch', vi.fn());
    render(<InventoryCapabilities.Provider value={{ inventoryFinanceRead, inventoryExport }}><DocumentActions pdfUrl="/api/receipts/12/pdf" title="Invented receipt" /></InventoryCapabilities.Provider>);
    expect(screen.queryByRole('button', { name: 'Preview' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'PDF' })).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('previews an authenticated PDF in-app and keeps both receipt downloads available', async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn(() => 'blob:opentin-receipt');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: true,
      blob: () => Promise.resolve(new Blob(['%PDF-receipt'], { type: 'application/pdf' })),
    })));

    render(<DocumentActions csvUrl="/api/receipts/12/export" pdfUrl="/api/receipts/12/pdf" title="Receipt REC-0012" />);

    expect(screen.getByRole('link', { name: 'PDF' })).toHaveAttribute('href', '/api/receipts/12/pdf');
    expect(screen.getByRole('link', { name: 'CSV' })).toHaveAttribute('href', '/api/receipts/12/export');
    const trigger = screen.getByRole('button', { name: 'Preview' });
    await user.click(trigger);

    expect(screen.getByRole('dialog', { name: 'Receipt REC-0012' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTitle('Receipt REC-0012 PDF preview')).toHaveAttribute('src', 'blob:opentin-receipt'));
    expect(fetch).toHaveBeenCalledWith('/api/receipts/12/pdf?preview=true', expect.objectContaining({ credentials: 'include' }));

    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:opentin-receipt');
  });

  it('appends the preview flag without discarding an existing query', () => {
    expect(previewDocumentUrl('/api/document.pdf?version=2')).toBe('/api/document.pdf?version=2&preview=true');
  });

  it('keeps a failed preview recoverable through the original PDF download', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({ detail: 'Preview temporarily unavailable' }) }));
    const user = userEvent.setup();
    render(<DocumentActions pdfUrl="/api/receipts/12/pdf" title="Receipt REC-0012" />);
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Preview temporarily unavailable');
    expect(screen.getByRole('link', { name: 'Download the PDF instead' })).toHaveAttribute('href', '/api/receipts/12/pdf');
    expect(screen.queryByTitle('Receipt REC-0012 PDF preview')).not.toBeInTheDocument();
  });

  it('does not create an object URL for a late PDF body after the dialog closes', async () => {
    let finishBlob;
    const createObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, blob: () => new Promise((resolve) => { finishBlob = resolve; }) }));
    const user = userEvent.setup();
    render(<DocumentActions pdfUrl="/api/receipts/12/pdf" title="Receipt REC-0012" />);
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    await user.click(screen.getByRole('button', { name: 'Close document preview' }));
    await act(async () => finishBlob(new Blob(['%PDF-late'], { type: 'application/pdf' })));
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('replaces PDF loading with a recoverable error when the body deadline aborts after headers', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async (url, { signal }) => ({ ok: true, blob: () => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('PDF body read aborted', 'AbortError')), { once: true })) })));
    render(<DocumentActions pdfUrl="/api/receipts/12/pdf" title="Receipt REC-0012" />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await act(async () => {});
    expect(screen.getByRole('status')).toHaveTextContent('Preparing PDF preview');
    await act(async () => vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS));
    expect(screen.getByRole('alert')).toHaveTextContent('Preview unavailable');
    expect(screen.getByRole('link', { name: 'Download the PDF instead' })).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
