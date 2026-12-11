import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import PosTableAndBillModal from '@/components/pos/PosTableAndBillModal';
import PosVariantPicker from '@/components/pos/PosVariantPicker';
import type { MenuItem } from '@/types';

// These POS modals moved from a hand-written role="dialog" to the shared
// useModalBehavior hook. The tests pin the keyboard and backdrop behaviour so a
// later refactor cannot drop it silently.

function renderTableModal(onClose = vi.fn()) {
  const utils = render(
    <PosTableAndBillModal
      open
      onClose={onClose}
      selectedTable=""
      selectedPax={1}
      onSelectTableAndPax={vi.fn()}
      openBills={[]}
      activeOpenBillId={null}
      onRecallOpenBill={vi.fn()}
      onMoveTable={vi.fn().mockResolvedValue(undefined)}
      onMergeBills={vi.fn().mockResolvedValue(undefined)}
      onCancelOpenBill={vi.fn().mockResolvedValue(undefined)}
    />,
  );
  return { ...utils, onClose };
}

describe('PosTableAndBillModal dialog behaviour', () => {
  it('is a labelled modal dialog', () => {
    renderTableModal();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleName('Manajemen Meja & Open Bill');
  });

  it('closes on Escape and on a backdrop click, not on a click inside the panel', () => {
    const { onClose } = renderTableModal();
    const dialog = screen.getByRole('dialog');

    fireEvent.click(dialog);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(dialog.parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('moves focus into the panel, locks page scroll and gives both back on close', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();

    const { unmount } = renderTableModal();
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(document.body.style.overflow).toBe('hidden');

    unmount();
    expect(document.body.style.overflow).toBe('');
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});

describe('PosVariantPicker dialog behaviour', () => {
  const item = {
    id: 'm1', store_id: 's1', name: 'Kopi Susu', price: 18000, category: 'Kopi', is_available: true,
    variants: [
      { name: 'Small', price: 16000 },
      { name: 'Large', price: 22000 },
    ],
  } as MenuItem;

  it('keeps initial focus on the first option, not the close button', async () => {
    render(<PosVariantPicker item={item} onConfirm={vi.fn()} onClose={vi.fn()} />);
    const firstOption = screen.getByRole('button', { name: /Small/ });
    expect(document.activeElement).toBe(firstOption);
    // The shared hook's deferred initial focus must not steal it afterwards.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(document.activeElement).toBe(firstOption);
  });

  it('closes on a backdrop click only', () => {
    const onClose = vi.fn();
    render(<PosVariantPicker item={item} onConfirm={vi.fn()} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    fireEvent.click(dialog);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(dialog.parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
