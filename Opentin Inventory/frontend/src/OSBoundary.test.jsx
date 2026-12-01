import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import OSBoundary from '@opentin-os-ui/OSBoundary.jsx';

afterEach(() => vi.restoreAllMocks());

function BrokenScreen() { throw new Error('Private fixture data should not appear in the fallback'); }

describe('OpenTin OS render recovery', () => {
  it('keeps healthy children visible', () => {
    render(<OSBoundary><p>Inventory workspace</p></OSBoundary>);
    expect(screen.getByText('Inventory workspace')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('provides a branded recovery after a render failure without exposing thrown details', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const reload = vi.fn();
    render(<OSBoundary current="inventory" onReload={reload}><BrokenScreen /></OSBoundary>);
    expect(screen.getByText('OpenTin OS')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('This screen could not be displayed');
    expect(screen.queryByText(/Private fixture data/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reload workspace' }));
    expect(reload).toHaveBeenCalledOnce();
  });
});
