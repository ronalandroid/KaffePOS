import { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import StoreProfilePanel from '@/components/settings/StoreProfilePanel';
import { LOGO_URL_HINT } from '@/lib/storeLogoUrl';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function Harness({ initial, onSave }: { initial: Record<string, unknown>; onSave: (form: Record<string, unknown>) => void }) {
  const [form, setForm] = useState<Record<string, unknown>>(initial);
  const logoRef = useRef<HTMLInputElement>(null);
  const update = (key: string, value: unknown) => {
    const next = { ...form, [key]: value };
    setForm(next);
    onSave(next);
  };
  return (
    <StoreProfilePanel
      form={form}
      update={update}
      setForm={setForm}
      triggerSave={onSave}
      logoRef={logoRef}
      handleLogoUpload={() => {}}
    />
  );
}

const logoField = () => screen.getByLabelText(/URL Logo/i);

describe('StoreProfilePanel logo link', () => {
  it('does not save a half-typed link and saves once it is a complete http(s) link', () => {
    const onSave = vi.fn();
    render(<Harness initial={{ logo_url: '' }} onSave={onSave} />);

    for (const partial of ['h', 'http', 'https:', 'https://', 'https://tokoku', 'https://tokoku.']) {
      fireEvent.change(logoField(), { target: { value: partial } });
    }
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.change(logoField(), { target: { value: 'https://tokoku.com/logo.png' } });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0]).toMatchObject({ logo_url: 'https://tokoku.com/logo.png' });
  });

  it('shows the hint under the field on blur for a link that is not http(s)', () => {
    const onSave = vi.fn();
    render(<Harness initial={{ logo_url: '' }} onSave={onSave} />);

    fireEvent.change(logoField(), { target: { value: 'javascript:alert(1)' } });
    fireEvent.blur(logoField());
    expect(screen.getByRole('alert')).toHaveTextContent(LOGO_URL_HINT);
    expect(logoField()).toHaveAttribute('aria-invalid', 'true');
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(logoField(), { target: { value: 'https://tokoku.com/logo.png' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(LOGO_URL_HINT).not.toMatch(/[!—]/);
  });

  it('clears a linked logo on blur when the field is emptied, but keeps an uploaded logo', () => {
    const linked = vi.fn();
    const { unmount } = render(<Harness initial={{ logo_url: 'https://tokoku.com/a.png' }} onSave={linked} />);
    fireEvent.change(logoField(), { target: { value: '' } });
    fireEvent.blur(logoField());
    expect(linked).toHaveBeenCalledWith(expect.objectContaining({ logo_url: '' }));
    unmount();

    const uploaded = vi.fn();
    render(<Harness initial={{ logo_url: PNG, logo_base64: PNG }} onSave={uploaded} />);
    expect(logoField()).toHaveValue('');
    fireEvent.blur(logoField());
    expect(uploaded).not.toHaveBeenCalled();
  });
});
