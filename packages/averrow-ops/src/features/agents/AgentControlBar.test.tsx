import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/utils';
import { AgentControlBar } from './Agents';
import type { Agent } from '@/hooks/useAgents';

vi.mock('@/lib/api', () => ({ api: { post: vi.fn(), get: vi.fn() } }));
import { api } from '@/lib/api';

const post = api.post as unknown as ReturnType<typeof vi.fn>;
const agent = { name: 'sentinel', agent_id: 'sentinel', circuit_state: 'tripped' } as unknown as Agent;

describe('AgentControlBar shows only the latest outcome', () => {
  beforeEach(() => vi.clearAllMocks());

  it('a failed trigger shows its error, a later successful action replaces it', async () => {
    post.mockResolvedValueOnce({ success: false, error: 'Agent not found', status: 404 });
    renderWithProviders(<AgentControlBar agent={agent} />);
    await userEvent.click(screen.getByRole('button', { name: 'Trigger now' }));
    expect(await screen.findByText(/Action failed: Agent not found/)).toBeInTheDocument();

    post.mockResolvedValueOnce({ success: true, data: {} });
    await userEvent.click(screen.getByRole('button', { name: 'Reset circuit' }));
    expect(await screen.findByText('Circuit reset')).toBeInTheDocument();
    expect(screen.queryByText(/Agent not found/)).toBeNull();
  });

  it('a run that came back failed is not reported as success', async () => {
    post.mockResolvedValueOnce({ success: true, data: { status: 'failed', error: 'D1 overloaded' } });
    renderWithProviders(<AgentControlBar agent={agent} />);
    await userEvent.click(screen.getByRole('button', { name: 'Trigger now' }));
    expect(await screen.findByText(/D1 overloaded/)).toBeInTheDocument();
    expect(screen.queryByText('Run finished')).toBeNull();
  });

  it('the error live region holds only the message, Dismiss sits outside it', async () => {
    post.mockResolvedValueOnce({ success: false, error: 'nope', status: 500 });
    renderWithProviders(<AgentControlBar agent={agent} />);
    await userEvent.click(screen.getByRole('button', { name: 'Trigger now' }));
    const region = (await screen.findByText(/Action failed: nope/)).closest('[aria-live]') as HTMLElement;
    expect(region.querySelectorAll('button')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/nope/)).toBeNull();
  });
});
