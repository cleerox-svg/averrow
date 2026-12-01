import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/utils';
import { AgentControlBar } from './Agents';
import type { Agent } from '@/hooks/useAgents';

vi.mock('@/lib/api', () => ({ api: { post: vi.fn(), get: vi.fn() } }));
import { api } from '@/lib/api';

const post = api.post as unknown as ReturnType<typeof vi.fn>;
const tripped = { name: 'sentinel', agent_id: 'sentinel', circuit_state: 'tripped' } as unknown as Agent;
const paused = { name: 'sentinel', agent_id: 'sentinel', circuit_state: 'manual_pause' } as unknown as Agent;
const closed = { name: 'sentinel', agent_id: 'sentinel', circuit_state: 'closed' } as unknown as Agent;

const click = (name: string | RegExp) => userEvent.click(screen.getByRole('button', { name }));
const confirmBtn = (what: string) => screen.getByRole('button', { name: `Confirm ${what} for sentinel` });

describe('AgentControlBar confirm step', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['Trigger now', 'Run now?', 'run now', '/api/agents/sentinel/trigger', closed],
    ['Pause', 'Pause agent?', 'pause agent', '/api/agents/sentinel/toggle', closed],
    ['Resume', 'Resume agent?', 'resume agent', '/api/agents/sentinel/toggle', paused],
    ['Reset circuit', 'Reset circuit?', 'reset circuit', '/api/agents/sentinel/reset-circuit', tripped],
  ] as const)('%s asks "%s", sends nothing until Confirm, focuses Confirm, Escape cancels', async (label, question, what, endpoint, agent) => {
    post.mockResolvedValue({ success: true, data: {} });
    renderWithProviders(<AgentControlBar agent={agent} />);
    await click(new RegExp(`^${label}$`));
    expect(screen.getByText(question)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    expect(confirmBtn(what)).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: new RegExp(`^${label}$`) })).toHaveFocus();

    await click(new RegExp(`^${label}$`));
    await userEvent.click(confirmBtn(what));
    expect(post).toHaveBeenCalledWith(endpoint, ...(label === 'Pause' ? [{ enabled: false }] : label === 'Resume' ? [{ enabled: true }] : []));
  });

  it('while one confirm is open the other actions are disabled', async () => {
    renderWithProviders(<AgentControlBar agent={tripped} />);
    await click(/^Trigger now$/);
    expect(screen.getByRole('button', { name: /^Pause$/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Reset circuit$/ })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: /^Pause$/ })).toBeEnabled();
  });

  it('a failed action shows its error; Retry goes back through confirm with focus on Confirm; a later action replaces the outcome', async () => {
    post.mockResolvedValueOnce({ success: false, error: 'Agent not found', status: 404 });
    renderWithProviders(<AgentControlBar agent={tripped} />);
    await click(/^Trigger now$/);
    await userEvent.click(confirmBtn('run now'));
    expect(await screen.findByText(/Action failed: Agent not found/)).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);

    await click('Retry');
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Run now?')).toBeInTheDocument();
    expect(confirmBtn('run now')).toHaveFocus();
    post.mockResolvedValueOnce({ success: true, data: { status: 'success' } });
    await userEvent.click(confirmBtn('run now'));
    expect(await screen.findByText('Run finished')).toBeInTheDocument();
    expect(screen.queryByText(/Agent not found/)).toBeNull();
    expect(screen.getByRole('button', { name: /^Trigger now$/ })).toHaveFocus();

    post.mockResolvedValueOnce({ success: true, data: {} });
    await click(/^Reset circuit$/);
    await userEvent.click(confirmBtn('reset circuit'));
    expect(await screen.findByText('Circuit reset')).toBeInTheDocument();
    expect(screen.queryByText('Run finished')).toBeNull();
  });

  it('a run that came back failed is not reported as success', async () => {
    post.mockResolvedValueOnce({ success: true, data: { status: 'failed', error: 'D1 overloaded' } });
    renderWithProviders(<AgentControlBar agent={closed} />);
    await click(/^Trigger now$/);
    await userEvent.click(confirmBtn('run now'));
    expect(await screen.findByText(/D1 overloaded/)).toBeInTheDocument();
    expect(screen.queryByText('Run finished')).toBeNull();
  });

  it('the error live region holds only the message, Retry and Dismiss sit outside it', async () => {
    post.mockResolvedValueOnce({ success: false, error: 'nope', status: 500 });
    renderWithProviders(<AgentControlBar agent={closed} />);
    await click(/^Trigger now$/);
    await userEvent.click(confirmBtn('run now'));
    const region = (await screen.findByText(/Action failed: nope/)).closest('[aria-live]') as HTMLElement;
    expect(region.querySelectorAll('button')).toHaveLength(0);
    await click('Dismiss');
    expect(screen.queryByText(/nope/)).toBeNull();
  });

  it('when the open item disappears the confirm closes and the others are usable again', async () => {
    const { rerender } = renderWithProviders(<AgentControlBar agent={tripped} />);
    await click(/^Reset circuit$/);
    expect(screen.getByRole('button', { name: /^Trigger now$/ })).toBeDisabled();
    rerender(<AgentControlBar agent={closed} />);
    expect(screen.queryByText('Reset circuit?')).toBeNull();
    expect(screen.getByRole('button', { name: /^Trigger now$/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /^Pause$/ })).toBeEnabled();
    expect(post).not.toHaveBeenCalled();
  });

  it('when the agent state flips during a Pause confirm nothing is sent and a note explains', async () => {
    const { rerender } = renderWithProviders(<AgentControlBar agent={closed} />);
    await click(/^Pause$/);
    expect(screen.getByText('Pause agent?')).toBeInTheDocument();
    rerender(<AgentControlBar agent={paused} />);
    expect(screen.queryByText('Pause agent?')).toBeNull();
    expect(screen.queryByText('Resume agent?')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Confirm/ })).toBeNull();
    expect(await screen.findByText(/Agent state changed/)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('a toggle Retry whose intent no longer applies does not reopen a confirm', async () => {
    post.mockResolvedValueOnce({ success: false, error: 'conflict', status: 409 });
    const { rerender } = renderWithProviders(<AgentControlBar agent={closed} />);
    await click(/^Pause$/);
    await userEvent.click(confirmBtn('pause agent'));
    await screen.findByText(/Action failed: conflict/);
    rerender(<AgentControlBar agent={paused} />);
    await click('Retry');
    expect(screen.queryByText(/Agent \w+\?|Pause agent\?|Resume agent\?/)).toBeNull();
    expect(await screen.findByText(/Agent state changed/)).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
  });
});
