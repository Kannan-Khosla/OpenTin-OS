import { StrictMode, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Modal from './Modal';

afterEach(() => vi.restoreAllMocks());

function Example() {
  const [open, setOpen] = useState(false);
  const [nested, setNested] = useState(false);
  return <><button onClick={() => setOpen(true)}>Edit item</button>{open && <Modal ariaLabel="Edit item" onClose={() => setOpen(false)} className="modal-backdrop"><section>
    <button onClick={() => setOpen(false)}>Close editor</button>
    <button onClick={() => setNested(true)}>Open scanner</button>
    {nested && <Modal ariaLabel="Scanner" onClose={() => setNested(false)}><section><button onClick={() => setNested(false)}>Close scanner</button></section></Modal>}
  </section></Modal>}</>;
}

describe('native modal behavior', () => {
  it('opens through the platform modal API and restores the trigger after closing, including Strict Mode', async () => {
    const showModal = vi.spyOn(HTMLDialogElement.prototype, 'showModal');
    const user = userEvent.setup();
    render(<StrictMode><Example /></StrictMode>);
    const trigger = screen.getByRole('button', { name: 'Edit item' });
    await user.click(trigger);
    expect(showModal).toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Edit item' })).toHaveAttribute('open');
    expect(screen.getByRole('button', { name: 'Close editor' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Close editor' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('handles native Escape cancellation through the latest controlled close guard', () => {
    const blocked = vi.fn();
    const close = vi.fn();
    const view = render(<Modal ariaLabel="Saving editor" onClose={blocked}><button>Save</button></Modal>);
    const dialog = screen.getByRole('dialog');
    const event = new Event('cancel', { cancelable: true });
    fireEvent(dialog, event);
    expect(event.defaultPrevented).toBe(true);
    expect(blocked).toHaveBeenCalledOnce();
    expect(dialog).toHaveAttribute('open');
    view.rerender(<Modal ariaLabel="Saving editor" onClose={close}><button>Save</button></Modal>);
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(close).toHaveBeenCalledOnce();
    expect(blocked).toHaveBeenCalledOnce();
  });

  it('only closes the top nested dialog on native cancellation and restores its parent control', async () => {
    const user = userEvent.setup();
    render(<Example />);
    await user.click(screen.getByRole('button', { name: 'Edit item' }));
    const trigger = screen.getByRole('button', { name: 'Open scanner' });
    await user.click(trigger);
    fireEvent(screen.getByRole('dialog', { name: 'Scanner' }), new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog', { name: 'Scanner' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Edit item' })).toHaveAttribute('open');
    expect(trigger).toHaveFocus();
  });

  it('distinguishes backdrop clicks from clicks inside the panel', () => {
    const close = vi.fn();
    render(<Modal ariaLabel="Editor" onClose={close}><section><button>Save</button></section></Modal>);
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Save' }));
    expect(close).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole('dialog'));
    expect(close).toHaveBeenCalledOnce();
  });
});
