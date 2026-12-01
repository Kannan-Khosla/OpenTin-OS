import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

vi.hoisted(() => vi.stubEnv('VITE_OPENTIN_OS_MODE', 'true'));
import DocumentActions from './DocumentActions';
import { InventoryCapabilities } from './inventoryCapabilities';
import MobileCodeScanner from './MobileCodeScanner';

afterEach(() => vi.unstubAllGlobals());
afterAll(() => vi.unstubAllEnvs());

it('keeps the PDF portal inside the shared OS theme even outside the application DOM', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({ detail: 'Preview unavailable' }) }));
  const user = userEvent.setup();
  const view = render(<InventoryCapabilities.Provider value={{ inventoryRead: true, inventoryFinanceRead: true, inventoryExport: true, inventoryCatalogWrite: false, inventoryStockWrite: false, inventoryAdmin: false }}><DocumentActions pdfUrl="/api/receipts/12/pdf" title="Receipt REC-0012" /></InventoryCapabilities.Provider>);
  await user.click(screen.getByRole('button', { name: 'Preview' }));
  const dialog = screen.getByRole('dialog', { name: 'Receipt REC-0012' });
  expect(view.container).not.toContainElement(dialog);
  expect(dialog).toHaveClass('opentin-os');
  expect(dialog).toHaveAttribute('aria-modal', 'false');
  expect(dialog).toHaveClass('workflow-panel');
  expect(dialog).toHaveTextContent('without leaving OpenTin OS');
  expect(await screen.findByRole('alert')).toHaveTextContent('Preview unavailable');
});

it('keeps the camera portal in the same OS theme and exposes a labelled manual fallback', async () => {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
  render(<MobileCodeScanner open onClose={() => {}} onDetected={() => {}} />);
  expect(screen.getByRole('dialog', { name: 'Scan an item code' })).toHaveClass('opentin-os');
  expect(await screen.findByRole('alert')).toHaveTextContent('Camera scanning is not supported by this browser');
  expect(screen.getByRole('textbox', { name: 'Enter barcode or SKU instead' })).toBeInTheDocument();
});
