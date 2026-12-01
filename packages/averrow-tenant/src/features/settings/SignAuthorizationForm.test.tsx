// Takedown consent defaults (owner decision 2026-12-01): a new signature starts
// with NO modules selected and the Manual posture. Automation is never implied;
// the admin must tick modules and pick Semi-Auto / Auto explicitly.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent } from '@testing-library/react';
import { renderWithProviders } from '@/test/utils';

vi.mock('@/lib/takedownAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/takedownAuthorization')>();
  return { ...actual, useSignAuthorization: vi.fn() };
});

import { useSignAuthorization } from '@/lib/takedownAuthorization';
import { SignAuthorizationForm } from './Settings';

const mutate = vi.fn();

beforeEach(() => {
  mutate.mockReset();
  vi.mocked(useSignAuthorization).mockReturnValue({
    mutate, isPending: false, error: null,
  } as unknown as ReturnType<typeof useSignAuthorization>);
});

const signButton = () => screen.getByRole('button', { name: /sign authorization/i });

function agree() {
  fireEvent.click(screen.getByRole('checkbox', { name: /I have authority/i }));
}

describe('SignAuthorizationForm — explicit consent defaults', () => {
  it('starts with no modules selected and the Manual posture', () => {
    renderWithProviders(<SignAuthorizationForm />);
    const moduleBoxes = screen
      .getAllByRole('checkbox')
      .filter((c) => !/I have authority/i.test(c.parentElement?.textContent ?? ''));
    expect(moduleBoxes.length).toBeGreaterThan(0);
    for (const box of moduleBoxes) expect((box as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/Manual: nothing is sent without your approval/i)).toBeTruthy();
    expect(screen.getByText(/Modules covered \(0 of/i)).toBeTruthy();
  });

  it('blocks signing with an inline message until a module is selected', () => {
    renderWithProviders(<SignAuthorizationForm />);
    agree();
    expect(screen.getByRole('alert').textContent).toMatch(/Select at least one module/i);
    expect((signButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(signButton().closest('form') as HTMLFormElement);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('sends Manual (off) by default once a module is ticked', () => {
    renderWithProviders(<SignAuthorizationForm />);
    fireEvent.click(screen.getByRole('checkbox', { name: /domain/i }));
    agree();
    expect((signButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(signButton());
    expect(mutate).toHaveBeenCalledTimes(1);
    const body = mutate.mock.calls[0]![0] as { scope: { mode: string; modules: string[]; high_risk_requires_per_takedown_approval: boolean } };
    expect(body.scope.mode).toBe('off');
    expect(body.scope.modules).toHaveLength(1);
    expect(body.scope.high_risk_requires_per_takedown_approval).toBe(true);
  });

  it('sends the explicitly chosen posture', () => {
    renderWithProviders(<SignAuthorizationForm />);
    fireEvent.click(screen.getByRole('checkbox', { name: /domain/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Semi-Auto' }));
    agree();
    fireEvent.click(signButton());
    const body = mutate.mock.calls[0]![0] as { scope: { mode: string } };
    expect(body.scope.mode).toBe('semi_auto');
  });
});
