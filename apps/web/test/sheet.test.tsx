import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Sheet } from '../src/components/ui/Sheet';
import '../src/i18n';

/** A parent that re-renders on every keystroke and passes a NEW inline `onClose` each time (the bug's trigger). */
function FormInSheet() {
  const [text, setText] = useState('');
  return (
    <Sheet open onClose={() => setText('')} title="Edit">
      <input aria-label="Name" value={text} onChange={(event) => setText(event.target.value)} />
    </Sheet>
  );
}

function Opener({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <Sheet
        open={open}
        onClose={() => {
          onClose?.();
          setOpen(false);
        }}
        title="Sheet"
      >
        <p>content</p>
      </Sheet>
    </>
  );
}

describe('Sheet focus handling', () => {
  it('keeps the focus in an input while the parent re-renders with a new onClose on every keystroke', async () => {
    const user = userEvent.setup();
    render(<FormInSheet />);
    const input = screen.getByLabelText('Name');
    await user.click(input);
    await user.keyboard('abcd');
    expect((input as HTMLInputElement).value).toBe('abcd'); // every key reached the input
    expect(document.activeElement).toBe(input);
  });

  it('moves the focus into the dialog once when it opens and gives it back when it closes', async () => {
    const user = userEvent.setup();
    render(<Opener />);
    const trigger = screen.getByRole('button', { name: 'Open' });
    await user.click(trigger);
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('Escape calls the latest onClose, not the one from the first render', async () => {
    const user = userEvent.setup();
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(
      <Sheet open onClose={first} title="Sheet">
        <p>content</p>
      </Sheet>,
    );
    rerender(
      <Sheet open onClose={second} title="Sheet">
        <p>content</p>
      </Sheet>,
    );
    await user.keyboard('{Escape}');
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });
});
