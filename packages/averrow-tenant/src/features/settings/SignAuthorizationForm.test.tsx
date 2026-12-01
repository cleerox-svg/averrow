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

import { useSignAuthorization, MODE_LABELS } from '@/lib/takedownAuthorization';
import { SignAuthorizationForm } from './Settings';

const mutate = vi.fn();

function mockSign(error: Error | null = null) {
  vi.mocked(useSignAuthorization).mockReturnValue({
    mutate, isPending: false, error,
  } as unknown as ReturnType<typeof useSignAuthorization>);
}

beforeEach(() => {
  mutate.mockReset();
  mockSign();
});

const signButton = () => screen.getByRole('button', { name: /sign authorization/i });
const moduleBoxes = () => screen.getAllByRole('checkbox').slice(0, -1); // last is the agreement
const agreeBox = () => screen.getByRole('checkbox', { name: /I have authority/i });

function agree() {
  fireEvent.click(agreeBox());
}

describe('SignAuthorizationForm — explicit consent defaults', () => {
  it('starts with no modules, Manual selected, no alert, and a neutral hint', () => {
    renderWithProviders(<SignAuthorizationForm />);
    expect(moduleBoxes().length).toBeGreaterThan(0);
    for (const box of moduleBoxes()) expect((box as HTMLInputElement).checked).toBe(false);
    expect(screen.getByRole('radio', { name: 'Manual' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/Manual: Averrow drafts takedowns and nothing is sent until you approve each one/i)).toBeTruthy();
    expect(screen.getByText(/Modules covered \(0 of/i)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/Choose at least one module/i).id).toBe('modules-hint');
    expect(MODE_LABELS.off).toBe('Manual');
  });

  it('keeps automatic follow-ups off and escalation manual by default', () => {
    renderWithProviders(<SignAuthorizationForm />);
    expect((screen.getByPlaceholderText('None') as HTMLInputElement).value).toBe('');
    fireEvent.click(moduleBoxes()[0]!);
    agree();
    fireEvent.click(signButton());
    const body = mutate.mock.calls[0]![0] as { scope: { auto_followup_breached_sla_hours: number | null; escalation: string } };
    expect(body.scope.auto_followup_breached_sla_hours).toBeNull();
    expect(body.scope.escalation).toBe('manual_only');
  });

  it('a blocked submit shows the error, focuses the first module and sends nothing', () => {
    renderWithProviders(<SignAuthorizationForm />);
    agree();
    expect(signButton().getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(signButton());
    expect(mutate).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/Choose at least one module/i);
    expect(document.activeElement).toBe(moduleBoxes()[0]);
    expect(screen.getByRole('group', { name: /Modules covered/i }).getAttribute('aria-invalid')).toBe('true');
  });

  it('an unchecked agreement raises its own error only after a blocked submit', () => {
    renderWithProviders(<SignAuthorizationForm />);
    fireEvent.click(moduleBoxes()[0]!);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(signButton());
    expect(mutate).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/authority/i);
    expect(document.activeElement).toBe(agreeBox());
  });

  it('sends Manual (off) by default once a module is ticked', () => {
    renderWithProviders(<SignAuthorizationForm />);
    fireEvent.click(moduleBoxes()[0]!);
    agree();
    expect(signButton().getAttribute('aria-disabled')).toBe('false');
    fireEvent.click(signButton());
    expect(mutate).toHaveBeenCalledTimes(1);
    const body = mutate.mock.calls[0]![0] as { scope: { mode: string; modules: string[]; high_risk_requires_per_takedown_approval: boolean } };
    expect(body.scope.mode).toBe('off');
    expect(body.scope.modules).toHaveLength(1);
    expect(body.scope.high_risk_requires_per_takedown_approval).toBe(true);
  });

  it('sends the explicitly chosen posture and supports arrow keys', () => {
    renderWithProviders(<SignAuthorizationForm />);
    fireEvent.click(moduleBoxes()[0]!);
    fireEvent.click(screen.getByRole('radio', { name: 'Semi-Auto' }));
    expect(screen.getByRole('radio', { name: 'Semi-Auto' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Semi-Auto' }), { key: 'ArrowRight' });
    expect(screen.getByRole('radio', { name: 'Auto' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/no approval step/i)).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Auto' }), { key: 'ArrowLeft' });
    agree();
    fireEvent.click(signButton());
    const body = mutate.mock.calls[0]![0] as { scope: { mode: string } };
    expect(body.scope.mode).toBe('semi_auto');
  });

  it('shows the server\'s reload message cleanly on a stale agreement version', () => {
    mockSign(new Error('This page is out of date. Reload the page to sign the current authorization agreement.'));
    renderWithProviders(<SignAuthorizationForm />);
    expect(screen.getByRole('alert').textContent).toMatch(/Reload the page/);
  });

  it.each(['0', '721', '1.5'])('rejects follow-up hours %s with an inline error and sends nothing', (v) => {
    renderWithProviders(<SignAuthorizationForm />);
    fireEvent.click(moduleBoxes()[0]!);
    fireEvent.change(screen.getByPlaceholderText('None'), { target: { value: v } });
    agree();
    fireEvent.click(signButton());
    expect(mutate).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/1 to 720/);
  });

  it('sends a valid follow-up value', () => {
    renderWithProviders(<SignAuthorizationForm />);
    fireEvent.click(moduleBoxes()[0]!);
    fireEvent.change(screen.getByPlaceholderText('None'), { target: { value: '72' } });
    agree();
    fireEvent.click(signButton());
    const body = mutate.mock.calls[0]![0] as { scope: { auto_followup_breached_sla_hours: number } };
    expect(body.scope.auto_followup_breached_sla_hours).toBe(72);
  });
});
